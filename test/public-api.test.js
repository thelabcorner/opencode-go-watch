import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../src/entry.js";
import { applyEffectiveObservation, readSnapshot, runWatch } from "../src/watcher.js";
import { readEffectiveZenSnapshot, runZenWatch } from "../src/zen.js";
import { goUsageValueSection, zenUsageValueSection } from "../src/usage-value-dashboard.js";

const fixture = (name) => readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const goHtml = await fixture("console-go.html");
const docsHtml = await fixture("console-docs-go.html");
const goApiText = await fixture("inference-go-models.json");
const zenHtml = await fixture("console-zen.html");
const zenDocsHtml = await fixture("console-docs-zen.html");
const zenApiText = await fixture("zen-models.json");

const GO_URL = "https://worker.test/console/go";
const GO_DOCS_URL = "https://worker.test/docs/console/go/";
const GO_API_URL = "https://worker.test/inference/go/v1/models";
const ZEN_URL = "https://worker.test/console/zen";
const ZEN_DOCS_URL = "https://worker.test/docs/zen/";
const ZEN_API_URL = "https://worker.test/inference/v1/models";

class FakeKV {
  map = new Map();
  writes = [];
  async get(key, options) {
    const value = this.map.get(key);
    if (value == null) return null;
    return options?.type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value) {
    this.writes.push(key);
    this.map.set(key, value);
  }
  async delete(key) { this.map.delete(key); }
}

function goEnv() {
  return {
    STATE: new FakeKV(),
    OPENCODE_GO_URL: GO_URL,
    OPENCODE_DOCS_URL: GO_DOCS_URL,
    OPENCODE_GO_MODELS_URL: GO_API_URL,
    TIMEZONE: "America/Chicago",
    NOTIFY_ON_BOOTSTRAP: "false",
  };
}

function zenEnv() {
  return {
    STATE: new FakeKV(),
    OPENCODE_ZEN_URL: ZEN_URL,
    OPENCODE_ZEN_DOCS_URL: ZEN_DOCS_URL,
    OPENCODE_ZEN_MODELS_URL: ZEN_API_URL,
    TIMEZONE: "America/Chicago",
    NOTIFY_ON_ZEN_BOOTSTRAP: "false",
  };
}

function goFetch({ etag = null } = {}) {
  return async (url, init = {}) => {
    if (etag && init.headers?.["if-none-match"] === etag) return new Response(null, { status: 304, headers: { etag } });
    const headers = etag ? { etag } : undefined;
    if (url === GO_URL) return new Response(goHtml, { status: 200, headers });
    if (url === GO_DOCS_URL) return new Response(docsHtml, { status: 200, headers });
    if (url === GO_API_URL) return new Response(goApiText, { status: 200, headers });
    return new Response("not found", { status: 404 });
  };
}

function zenFetch({ etag = null } = {}) {
  return async (url, init = {}) => {
    if (etag && init.headers?.["if-none-match"] === etag) return new Response(null, { status: 304, headers: { etag } });
    const headers = etag ? { etag } : undefined;
    if (url === ZEN_URL) return new Response(zenHtml, { status: 200, headers });
    if (url === ZEN_DOCS_URL) return new Response(zenDocsHtml, { status: 200, headers });
    if (url === ZEN_API_URL) return new Response(zenApiText, { status: 200, headers });
    return new Response("not found", { status: 404 });
  };
}

async function getJson(env, path) {
  const response = await worker.fetch(new Request(`https://worker.test${path}`), env);
  return { response, body: await response.json() };
}

async function bootstrapGo(now = new Date()) {
  const env = goEnv();
  const result = await runWatch(env, { fetchImpl: goFetch(), now, forceNotify: false });
  assert.equal(result.status, "bootstrapped");
  return env;
}

async function bootstrapZen(now = new Date()) {
  const env = zenEnv();
  const result = await runZenWatch(env, { fetchImpl: zenFetch(), now });
  assert.equal(result.status, "bootstrapped");
  return env;
}

test("Go catalog exposes allowance presence separately and structured identity", async () => {
  const env = await bootstrapGo(new Date());
  const { response, body } = await getJson(env, "/catalog");
  assert.equal(response.status, 200);
  assert.equal(body.stale, false);
  assert.equal(body.provenance.catalogSource, "api");
  assert.equal(body.provenance.catalogFreshness, "recent");
  assert.match(body.provenance.catalogObservedAt, /^\d{4}-/);
  assert.equal(body.modelCount, body.models.length);
  const kimi = body.models.find((model) => model.id === "kimi-k3");
  assert.equal(kimi.monthlyUsageState, "present");
  assert.deepEqual(kimi.allowancePlans, { go: "present", "go-plus": "present", "go-teams": "present" });
  assert.equal(kimi.canonicalId, "moonshotai/kimi-k3");
  assert.equal(kimi.cost.text.input.price, 3);
  assert.equal(kimi.type, "chat");
  const free = body.models.find((model) => model.id === "iceman-contributor-free");
  assert.equal(free.monthlyUsageState, "null");
  assert.equal(free.allowanceState, "null");
  assert.equal(free.free, true);
  assert.equal(free.quotaExempt, true);

  const raw = await readSnapshot(env);
  const clone = structuredClone(raw);
  delete clone.api.catalog.find((model) => model.id === "kimi-k3").monthlyUsage;
  await env.STATE.put("snapshot:v1", JSON.stringify(clone));
  const missing = await getJson(env, "/catalog");
  assert.equal(missing.body.models.find((model) => model.id === "kimi-k3").monthlyUsageState, "missing");
});

test("last-good catalog is stale even with a recent semantic checkedAt", async () => {
  const now = new Date();
  const env = await bootstrapGo(now);
  const raw = await readSnapshot(env);
  const stale = structuredClone(raw);
  stale.api.catalogSource = "last-good";
  stale.api.catalogFetchedAt = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
  stale.checkedAt = now.toISOString();
  await env.STATE.put("snapshot:v1", JSON.stringify(stale));

  const { body } = await getJson(env, "/catalog");
  assert.equal(body.stale, true);
  assert.equal(body.provenance.catalogState, "last-good");
  assert.equal(body.provenance.catalogFreshness, "stale");
  assert.equal(body.provenance.staleReason, "last-good-catalog");
  assert.equal(body.provenance.semanticCheckedAt, now.toISOString());
  assert.equal(body.provenance.catalogObservedAt, stale.api.catalogFetchedAt);

  const ranking = await getJson(env, "/usage-yield");
  assert.equal(ranking.response.status, 200);
  assert.equal(ranking.body.provenance.catalogSource, "last-good");
  assert.equal(ranking.body.provenance.catalogState, "last-good");
  assert.equal(ranking.body.provenance.stale, true);
  assert.ok(ranking.body.entries.some((entry) => entry.warnings?.some((warning) => /last-good/.test(warning))));
});

test("unchanged polls advance catalog validation without rewriting the semantic snapshot", async () => {
  const semanticAt = new Date(Date.now() - 40 * 60 * 1000);
  const validationAt = new Date(Date.now() - 5 * 60 * 1000);
  const env = await bootstrapGo(semanticAt);
  const before = await readSnapshot(env);
  const writesBefore = env.STATE.writes.length;

  const second = await runWatch(env, { fetchImpl: goFetch(), now: validationAt, forceNotify: false });
  assert.equal(second.status, "unchanged");
  const after = await readSnapshot(env);
  assert.equal(after.checkedAt, before.checkedAt, "semantic snapshot must not be rewritten on unchanged polls");
  assert.equal(after.api.catalogFetchedAt, before.api.catalogFetchedAt, "stored snapshot keeps semantic catalog time");
  const secondWrites = env.STATE.writes.slice(writesBefore);
  assert.ok(secondWrites.includes("hot:v1"));
  assert.ok(!secondWrites.includes("snapshot:v1"));

  const hot = await env.STATE.get("hot:v1", { type: "json" });
  assert.ok(hot.sourceState.api.validatedAt);
  const effective = applyEffectiveObservation(after, hot);
  assert.equal(effective.checkedAt, before.checkedAt);
  assert.equal(effective.api.catalogFetchedAt, hot.sourceState.api.validatedAt);
  assert.equal(effective.validation.semanticCheckedAt, before.checkedAt);
  assert.equal(effective.validation.catalogObservedAt, hot.sourceState.api.validatedAt);

  const { body } = await getJson(env, "/catalog");
  assert.equal(body.stale, false, "recent API validation keeps the catalog fresh");
  assert.equal(body.provenance.snapshotStale, true, "old semantic checkedAt is reported separately");
  assert.equal(body.provenance.semanticCheckedAt, before.checkedAt);
  assert.equal(body.provenance.catalogObservedAt, hot.sourceState.api.validatedAt);
});

test("a recent checkedAt alone never makes an old catalog fresh", async () => {
  const env = goEnv();
  const now = new Date();
  const raw = await (async () => {
    await runWatch(env, { fetchImpl: goFetch(), now: new Date(now.getTime() - 3 * 60 * 60 * 1000) });
    return readSnapshot(env);
  })();
  const oldCatalog = structuredClone(raw);
  oldCatalog.checkedAt = now.toISOString();
  oldCatalog.api.catalogFetchedAt = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
  await env.STATE.put("snapshot:v1", JSON.stringify(oldCatalog));
  await env.STATE.delete("hot:v1");
  const { body } = await getJson(env, "/catalog");
  assert.equal(body.stale, true);
  assert.equal(body.provenance.catalogFreshness, "stale");
  assert.equal(body.provenance.snapshotStale, false);
  assert.equal(body.provenance.catalogObservedAt, oldCatalog.api.catalogFetchedAt);
});

test("public usage-yield supports every Go plan query and fails closed for invalid or legacy plan requests", async () => {
  const env = await bootstrapGo(new Date());
  for (const plan of ["go", "go-plus", "go-teams"]) {
    const { response, body } = await getJson(env, `/usage-yield?plan=${plan}`);
    assert.equal(response.status, 200);
    assert.equal(body.plan, plan);
    assert.ok(body.paidEntries.length > 0);
    assert.equal(body.provenance.catalogState, "recent");
    assert.equal(body.calibration.stats.uniqueWorkloads, 16);
    assert.equal(body.calibration.currentlyPublished, false);
    assert.ok(body.paidEntries.every((entry) => entry.goCapacityByPlan?.go && entry.goCapacityByPlan?.["go-plus"] && entry.goCapacityByPlan?.["go-teams"]));
    assert.ok(body.paidEntries.every((entry) => entry.expectedWeeklyCostPerEquivalentRequest > 0 && entry.instantaneousCostPerEquivalentRequest > 0));
  }
  const invalid = await getJson(env, "/usage-yield?plan=fake");
  assert.equal(invalid.response.status, 400);
  assert.deepEqual(invalid.body.plans, ["go", "go-plus", "go-teams"]);

  const legacyEnv = goEnv();
  await legacyEnv.STATE.put("snapshot:v1", JSON.stringify({ schema: 9, checkedAt: new Date().toISOString(), docs: { notes: {} }, go: { chart: {} } }));
  const legacyDefault = await getJson(legacyEnv, "/usage-yield");
  assert.equal(legacyDefault.response.status, 200);
  const legacyPlan = await getJson(legacyEnv, "/usage-yield?plan=go-plus");
  assert.equal(legacyPlan.response.status, 409);
});

test("Zen catalog exposes structured raw cost, identity, and landing offers", async () => {
  const env = await bootstrapZen(new Date());
  const { body } = await getJson(env, "/zen/catalog");
  assert.equal(body.stale, false);
  assert.equal(body.provenance.catalogFreshness, "recent");
  const gpt = body.models.find((model) => model.id === "gpt-6.2-astra");
  assert.equal(gpt.type, "chat");
  assert.equal(gpt.canonicalId, "openai/gpt-6.2-astra");
  assert.equal(gpt.ownedBy, "opencode");
  assert.equal(gpt.cost.text.input.price, 8);
  assert.equal(gpt.limits.context, 1050000);
  assert.equal(gpt.identity.canonicalId, "openai/gpt-6.2-astra");
  const image = body.models.find((model) => model.id === "gpt-image-2.5-sunburst");
  assert.equal(image.type, "image");
  assert.equal(image.cost.image.output.price, 1);
  assert.ok(body.landing.offers.length >= 1);

  const ranking = await getJson(env, "/zen/usage-yield");
  assert.equal(ranking.response.status, 200);
  assert.equal(ranking.body.provenance.catalogState, "recent");
  assert.ok(ranking.body.paidEntries.length > 0);
});

test("Zen 304 validation advances catalog observation without rewriting the snapshot", async () => {
  const semanticAt = new Date(Date.now() - 40 * 60 * 1000);
  const validationAt = new Date(Date.now() - 5 * 60 * 1000);
  const env = zenEnv();
  const first = await runZenWatch(env, { fetchImpl: zenFetch({ etag: '"z1"' }), now: semanticAt });
  assert.equal(first.status, "bootstrapped");
  const rawBefore = await env.STATE.get("zen:snapshot:v1", { type: "json" });
  const second = await runZenWatch(env, { fetchImpl: zenFetch({ etag: '"z1"' }), now: validationAt });
  assert.equal(second.status, "unchanged");
  const rawAfter = await env.STATE.get("zen:snapshot:v1", { type: "json" });
  assert.equal(rawAfter.checkedAt, rawBefore.checkedAt);
  const effective = await readEffectiveZenSnapshot(env);
  assert.equal(effective.checkedAt, rawBefore.checkedAt);
  assert.ok(effective.api.catalogFetchedAt >= validationAt.toISOString());
  assert.equal(effective.validation.semanticCheckedAt, rawBefore.checkedAt);
});

test("dashboards disclose pinned historical calibration, freshness, and expected/instant pricing", async () => {
  const go = await bootstrapGo(new Date());
  const goStatus = await getJson(go, "/catalog");
  assert.equal(goStatus.response.status, 200);
  const goRaw = await readSnapshot(go);
  const goHtmlSection = goUsageValueSection({ ...goRaw, api: { ...goRaw.api, catalogFetchedAt: new Date().toISOString(), catalogSource: "api" } });
  assert.match(goHtmlSection, /pinned historical benchmark/);
  assert.match(goHtmlSection, /not currently published/);
  assert.match(goHtmlSection, /Expected \/ instant/);
  assert.match(goHtmlSection, /Catalog api/);
  assert.doesNotMatch(goHtmlSection, /observed OpenCode agent workload corpus/);

  const zen = await bootstrapZen(new Date());
  const zenRaw = await readEffectiveZenSnapshot(zen);
  const zenHtmlSection = zenUsageValueSection(zenRaw, goRaw);
  assert.match(zenHtmlSection, /pinned historical benchmark/);
  assert.match(zenHtmlSection, /not currently published/);
  assert.match(zenHtmlSection, /Expected \/ instant/);
});

test("HTML-only semantic changes advance semanticCheckedAt without advancing stored catalogFetchedAt", async () => {
  const semanticAt = new Date(Date.now() - 20 * 60 * 1000);
  const htmlChangeAt = new Date(Date.now() - 5 * 60 * 1000);
  const env = goEnv();
  await runWatch(env, { fetchImpl: goFetch(), now: semanticAt });
  const before = await readSnapshot(env);

  const changedDocs = docsHtml.replace("30 days", "31 days");
  assert.notEqual(changedDocs, docsHtml);
  const changedFetch = async (url) => {
    if (url === GO_URL) return new Response(goHtml, { status: 200 });
    if (url === GO_DOCS_URL) return new Response(changedDocs, { status: 200 });
    if (url === GO_API_URL) return new Response(goApiText, { status: 200 });
    return new Response("not found", { status: 404 });
  };
  const result = await runWatch(env, { fetchImpl: changedFetch, now: htmlChangeAt });
  assert.equal(result.status, "changed");
  const after = await readSnapshot(env);
  assert.equal(after.checkedAt, htmlChangeAt.toISOString());
  assert.equal(after.api.catalogFetchedAt, before.api.catalogFetchedAt, "docs-only change must not advance stored API catalog time");
  const hot = await env.STATE.get("hot:v1", { type: "json" });
  assert.equal(hot.sourceState.api.validatedAt, htmlChangeAt.toISOString());

  const { body } = await getJson(env, "/catalog");
  assert.equal(body.provenance.semanticCheckedAt, htmlChangeAt.toISOString());
  assert.equal(body.provenance.catalogObservedAt, htmlChangeAt.toISOString());
  assert.equal(body.provenance.catalogFreshness, "recent");
});

test("rich-to-bare API downgrade preserves last-good economics and stays stale without removal alerts", async () => {
  const semanticAt = new Date(Date.now() - 20 * 60 * 1000);
  const degradedAt = new Date(Date.now() - 5 * 60 * 1000);
  const env = await bootstrapGo(semanticAt);
  const before = await readSnapshot(env);
  const bare = JSON.stringify({
    object: "list",
    data: before.api.modelIds.map((id) => ({ id, object: "model", created: 1, owned_by: "opencode" })),
  });
  const bareFetch = async (url) => {
    if (url === GO_URL) return new Response(goHtml, { status: 200 });
    if (url === GO_DOCS_URL) return new Response(docsHtml, { status: 200 });
    if (url === GO_API_URL) return new Response(bare, { status: 200 });
    return new Response("not found", { status: 404 });
  };
  const result = await runWatch(env, { fetchImpl: bareFetch, now: degradedAt });
  assert.equal(result.status, "changed");
  assert.ok(result.changes.some((change) => change.type === "go_api_catalog_degraded"));
  assert.ok(!result.changes.some((change) => change.type === "go_api_model_removed"));
  const after = await readSnapshot(env);
  assert.equal(after.api.catalogSource, "last-good");
  assert.equal(after.api.catalogFetchedAt, before.api.catalogFetchedAt);
  assert.equal(after.api.catalog.length, before.api.catalog.length);
  const hot = await env.STATE.get("hot:v1", { type: "json" });
  assert.equal(hot.sourceState.api.validatedAt, degradedAt.toISOString());
  const { body } = await getJson(env, "/catalog");
  assert.equal(body.stale, true);
  assert.equal(body.provenance.catalogState, "last-good");
  assert.equal(body.provenance.catalogObservedAt, before.api.catalogFetchedAt);
});

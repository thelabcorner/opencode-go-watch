import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseDocsPage, parseGoPage } from "../src/parsers.js";
import { parseGoModelsApi, preserveGoApiEconomics } from "../src/go-api.js";
import {
  enrichGoSnapshot,
  parseConsoleGoLanding,
  parseConsoleZenLanding,
  prepareConsoleGoLanding,
  prepareConsoleZenLanding,
  translateCostRows,
} from "../src/console-sources.js";
import {
  buildZenSnapshot,
  diffZenSnapshots,
  parseZenDocs,
  parseZenModelsApi,
} from "../src/zen.js";
import { decodeConsoleCatalog, hasUsablePricing, isFree, isQuotaExempt } from "../src/console-economics.js";
import worker from "../src/entry.js";
import { collectSnapshot, runWatch, readEffectiveSnapshot, readSnapshot } from "../src/watcher.js";
import { runZenWatch, readEffectiveZenSnapshot, readZenSnapshot } from "../src/zen.js";

const fixture = (name) => readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const goHtml = await fixture("console-go.html");
const docsHtml = await fixture("console-docs-go.html");
const goApiText = await fixture("inference-go-models.json");
const zenLandingHtml = await fixture("console-zen.html");
const zenApiText = await fixture("zen-models.json");
const zenDocsHtml = await fixture("console-docs-zen.html");

function goSources() {
  const go = parseGoPage(goHtml);
  const docs = parseDocsPage(docsHtml);
  const api = parseGoModelsApi(goApiText);
  return { go, docs, api, enriched: enrichGoSnapshot(go, docs, api) };
}

function row(id, name, requests, usage) {
  return `<tr data-model="${id}" data-layer="model-row"><th><span data-layer="model-name" title="${name}">${name}</span></th><td data-allowance-type="requests"><div data-layer="requests"><span data-layer="allowance" data-plan="go"><span data-layer="current-value">${requests}</span></span></div></td><td data-allowance-type="usage"><div data-layer="usage"><span data-layer="allowance" data-plan="go"><span data-layer="current-value">${usage}</span></span></div></td></tr>`;
}

test("Console Go landing parses per-plan estimates, allowance, notes, and explicit infinity", () => {
  const go = parseGoPage(goHtml);
  assert.equal(Object.keys(go.chart).length, 6);
  assert.deepEqual(
    { requests5h: go.chart["Kimi K3"].requests5h, monthly: go.chart["Kimi K3"].monthlyAllowanceUsd, plus: go.chart["Kimi K3"].plusRequests5h, plusMonthly: go.chart["Kimi K3"].plusMonthlyAllowanceUsd },
    { requests5h: 98, monthly: 15, plus: 392, plusMonthly: 60 },
  );
  assert.equal(go.chart["Beam Contributor"].limitState, "unlimited");
  assert.equal(go.chart["Beam Contributor"].limitEvidence, "chart_explicit_text");
  assert.equal(go.chart["Beam Contributor"].monthlyAllowanceUsd, null);
  assert.match(go.models["beam-contributor"].notes, /Limited regions/);
  assert.equal(go.models["iceman-contributor-free"].isNew, false);
  assert.equal(go.plans.go["kimi-k3"].requests5h, 98);
  assert.equal(go.plans["go-plus"]["kimi-k3"].monthlyAllowanceUsd, 60);
});

test("Console Go landing generalizes to sibling rows and never treats blank allowance as infinity", () => {
  const prepared = prepareConsoleGoLanding(`<table data-layer="model-table"><tbody>
    ${row("future-model", "Future Model", "1,234", "$42")}
    ${row("blank-usage", "Blank Usage", "77", "")}
    ${row("affirmative-infinite", "Affirmative Infinite", "∞", "")}
  </tbody></table>`);
  const parsed = parseConsoleGoLanding(prepared);
  assert.deepEqual(parsed.chart["Future Model"], {
    requests5h: 1234,
    baseRequests5h: null,
    monthlyAllowanceUsd: 42,
    baseMonthlyAllowanceUsd: null,
    bonus: null,
    regionUrl: null,
    limitState: "finite",
    limitEvidence: "chart_numeric",
    unlimited: false,
  });
  assert.equal(parsed.chart["Blank Usage"].monthlyAllowanceUsd, null);
  assert.equal(parsed.chart["Blank Usage"].limitState, "finite");
  assert.equal(parsed.chart["Affirmative Infinite"].limitState, "unlimited");
  assert.equal(parsed.chart["Affirmative Infinite"].unlimited, true);

  assert.throws(
    () => parseConsoleGoLanding(prepareConsoleGoLanding(`<table data-layer="model-table"><tbody>${row("blank-request", "Blank Request", "", "$10")}</tbody></table>`)),
    /invalid Go request estimate/,
  );
});

test("Console Go docs expose all plan tiers, allowance policy, privacy, and reference limits", () => {
  const docs = parseDocsPage(docsHtml);
  assert.equal(docs.mode, "console");
  assert.equal(docs.plans.go.priceUsd, 10);
  assert.equal(docs.plans["go-plus"].priceUsd, 40);
  assert.equal(docs.plans["go-teams"].memberPriceUsd, 20);
  assert.equal(docs.plans["go-teams"].minimumMembers, 2);
  assert.deepEqual(
    { five: docs.planPolicy.fiveHourPercent, week: docs.planPolicy.weeklyPercent, month: docs.planPolicy.monthlyPercent },
    { five: 20, week: 50, month: 100 },
  );
  assert.equal(docs.planPolicy.weeklyReset, "monday-utc");
  assert.equal(docs.planPolicy.monthlyReset, "paid-period");
  assert.deepEqual(docs.limits, { fiveHourUsd: 12, weeklyUsd: 30, monthlyUsd: 60 });
  assert.match(docs.privacy["Grok 4.7"], /30 days/);
});

test("Console Go API catalog is an ordered array with canonical identity, distinct types, and raw cost regimes", () => {
  const api = parseGoModelsApi(goApiText);
  assert.ok(Array.isArray(api.catalog));
  assert.equal(api.catalog.length, api.modelIds.length);
  assert.equal(api.catalogById["kimi-k3"].canonicalId, "moonshotai/kimi-k3");
  assert.equal(api.catalogById["jev-1.14"].type, "decision");
  assert.equal(api.catalogById["text-embedding-3-small"].type, "embedding");
  assert.equal(api.catalogById["iceman-contributor-free"].monthlyUsage, null);
  assert.equal(api.catalogById["iceman-contributor-free"].training, true);
  assert.equal(api.catalogById["grok-4.7"].limitedRegions, false);
  assert.equal(api.catalogById["grok-4.7"].cost.text.input.overrides[0].when.context.gt, 200000);
  assert.equal(api.catalogById["deepseek-v4.1-flash"].cost.multipliers[0].factor, 2);
  assert.equal(hasUsablePricing(api.catalogById["kimi-k3"]), true);
});

test("Console catalog decoding distinguishes free, quota-exempt, and unknown nonchat pricing", () => {
  const api = parseGoModelsApi(goApiText);
  const free = api.catalogById["iceman-contributor-free"];
  assert.equal(isFree(free), true);
  assert.equal(isQuotaExempt(free), true);
  assert.equal(api.catalogById["kimi-k3"].monthlyUsage["go-teams"], 20);
  assert.equal(translateCostRows(api.catalogById["grok-4.7"], 15)[1][1].outputPerM, 12);
});

test("API-first enrichment derives workload estimates, current context pricing, plus allowances, and privacy", () => {
  const { enriched } = goSources();
  const request = enriched.docs.requests["Kimi K3"];
  assert.equal(request.limitState, "finite");
  assert.equal(request.limitEvidence, "landing_estimate");
  assert.equal(request.requests5h, 98);
  assert.equal(request.requestsWeek, 245);
  assert.equal(request.requestsMonth, 490);
  assert.equal(request.estimate, true);
  assert.match(request.estimateBasis, /landing 5h estimate/);
  assert.equal(enriched.docs.requests["text-embedding-3-small"].limitState, "unknown");
  assert.equal(enriched.docs.requests["text-embedding-3-small"].limitEvidence, "api_only_no_estimate");
  assert.equal(enriched.docs.requests["Iceman Contributor Free"].limitState, "unlimited");
  assert.equal(enriched.docs.requestsPlus["Kimi K3"].requests5h, 392);
  assert.equal(enriched.docs.pricing["Kimi K3"].usageUsd, 15);
  assert.equal(enriched.docs.pricingPlus["Kimi K3"].usageUsd, 60);
  assert.equal(enriched.docs.pricing["Grok 4.7 (context > 200K tokens)"].inputPerM, 4);
  assert.equal(enriched.docs.pricing["Grok 4.7 (context > 200K tokens)"].outputPerM, 12);
  assert.deepEqual(
    { type: enriched.docs.modelTypes["Kimi K3"], canonical: enriched.docs.canonicalIds["Kimi K3"] },
    { type: "chat", canonical: "moonshotai/kimi-k3" },
  );
  assert.equal(enriched.docs.privacyById["grok-4.7"].training, false);
  assert.equal(enriched.docs.privacyById["grok-4.7"].zdr, false);
  assert.equal(enriched.docs.privacyById["grok-4.7"].retention, "30 days");
});

test("rich-to-bare API downgrade preserves last good economics and fails closed on identity change", () => {
  const rich = parseGoModelsApi(goApiText);
  const bareSame = parseGoModelsApi(JSON.stringify({ object: "list", data: rich.modelIds.map((id) => ({ id, object: "model", created: 1, owned_by: "opencode" })) }));
  const preserved = preserveGoApiEconomics(bareSame, { ...rich, catalogFetchedAt: "2026-11-01T00:00:00.000Z", catalogSource: "api" }, new Date("2026-12-03T00:00:00.000Z"));
  assert.equal(preserved.catalogSource, "last-good");
  assert.equal(preserved.catalogFetchedAt, "2026-11-01T00:00:00.000Z");
  assert.equal(preserved.catalog.length, rich.catalog.length);
  assert.equal(preserved.catalogById["kimi-k3"].monthlyUsage.go, 15);

  const bareChanged = parseGoModelsApi(JSON.stringify({ object: "list", data: [...rich.modelIds, "future-model"].map((id) => ({ id, object: "model", created: 1, owned_by: "opencode" })) }));
  assert.throws(
    () => preserveGoApiEconomics(bareChanged, { ...rich, catalogSource: "api" }, new Date()),
    /lost structured economics while model identity changed/,
  );
});

test("Zen landing exposes current vs list prices, sale labels, and never treats a dash as infinity", () => {
  const prepared = prepareConsoleZenLanding(zenLandingHtml);
  const landing = parseConsoleZenLanding(prepared);
  const glm = landing.models["glm-5.3"];
  assert.equal(glm.sale, "60% off");
  assert.equal(glm.prices.input.current, 0.56);
  assert.equal(glm.prices.input.list, 1.4);
  assert.equal(glm.prices["cache-write"].current, null);
  assert.ok(landing.offers.includes("60% off"));
  assert.doesNotMatch(JSON.stringify(landing), /Infinity/);
});

test("Zen API catalog and snapshot preserve nonchat identity, canonical IDs, free state, and structured pricing", () => {
  const docs = parseZenDocs(zenDocsHtml);
  const api = parseZenModelsApi(zenApiText);
  const landing = parseConsoleZenLanding(prepareConsoleZenLanding(zenLandingHtml));
  const snapshot = buildZenSnapshot(docs, api, landing, "2026-12-03T00:00:00.000Z");
  assert.equal(snapshot.schema, 2);
  assert.ok(Array.isArray(api.catalog));
  assert.equal(snapshot.models["gpt-6.2-astra"].type, "chat");
  assert.equal(snapshot.models["gpt-6.2-astra"].canonicalId, "openai/gpt-6.2-astra");
  assert.equal(snapshot.models["text-embedding-3-large"].type, "embedding");
  assert.equal(snapshot.models["text-embedding-3-large"].pricing[0].inputPerM, 0.13);
  assert.equal(snapshot.models["gpt-image-2.5-sunburst"].type, "image");
  assert.equal(snapshot.models["big-pickle"].free, true);
  assert.equal(snapshot.landing.models["glm-5.3"].sale, "60% off");
});

test("Zen landing semantic diff is typed and a stable landing is silent", () => {
  const docs = parseZenDocs(zenDocsHtml);
  const api = parseZenModelsApi(zenApiText);
  const landing = parseConsoleZenLanding(prepareConsoleZenLanding(zenLandingHtml));
  const before = buildZenSnapshot(docs, api, landing, "2026-12-03T00:00:00.000Z");
  assert.deepEqual(diffZenSnapshots(before, before), []);

  const changedLanding = structuredClone(landing);
  changedLanding.models["glm-5.3"].prices.input.current = 0.42;
  changedLanding.models["glm-5.3"].sale = "70% off";
  const after = buildZenSnapshot(docs, api, changedLanding, "2026-12-03T00:01:00.000Z");
  const types = new Set(diffZenSnapshots(before, after).map((change) => change.type));
  assert.ok(types.has("zen_landing_price_changed"));
  assert.ok(types.has("zen_landing_sale_changed"));
});

test("public catalog JSON is provenance-bearing, stale-aware, and free of monitored HTML", async () => {
  const { go, enriched } = goSources();
  const snapshot = { schema: 9, checkedAt: "2026-01-01T00:00:00.000Z", sources: { go: "https://opencode.ai/console/go" }, sourceState: {}, ...enriched, api: {
    ...parseGoModelsApi(goApiText),
    catalogFetchedAt: "2026-01-01T00:00:00.000Z",
    catalogSource: "api",
  } };
  const store = new Map([["snapshot:v1", JSON.stringify(snapshot)], ["zen:snapshot:v1", JSON.stringify({ schema: 2, checkedAt: "2026-01-01T00:00:00.000Z", sources: {}, models: {}, landing: { offers: [], models: {} } })]]);
  const env = { STATE: { async get(key, options) { const value = store.get(key); return value == null ? null : options?.type === "json" ? JSON.parse(value) : value; } } };
  const response = await worker.fetch(new Request("https://watch.test/catalog"), env);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.stale, true);
  assert.equal(body.provenance.sources.go, "https://opencode.ai/console/go");
  assert.equal(body.provenance.catalogSource, "api");
  assert.ok(Array.isArray(body.models));
  assert.equal(body.models.find((model) => model.id === "kimi-k3").canonicalId, "moonshotai/kimi-k3");
  const text = JSON.stringify(body);
  assert.doesNotMatch(text, /monitorStructure|<script|TELEGRAM|ADMIN_TOKEN/);
  assert.equal(go.chart["Kimi K3"].requests5h, 98);
});

class FakeKV {
  map = new Map();
  async get(key, options) {
    const value = this.map.get(key);
    if (value == null) return null;
    return options?.type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value) { this.map.set(key, value); }
  async delete(key) { this.map.delete(key); }
}

test("Go collection and Zen watcher bootstrap from the live Console source shapes", async () => {
  const goEnv = {
    STATE: new FakeKV(),
    OPENCODE_GO_URL: "https://live.test/console/go",
    OPENCODE_DOCS_URL: "https://live.test/docs/console/go/",
    OPENCODE_GO_MODELS_URL: "https://live.test/inference/go/v1/models",
  };
  const goFetch = async (url) => {
    if (url === goEnv.OPENCODE_GO_URL) return new Response(goHtml, { status: 200 });
    if (url === goEnv.OPENCODE_DOCS_URL) return new Response(docsHtml, { status: 200 });
    if (url === goEnv.OPENCODE_GO_MODELS_URL) return new Response(goApiText, { status: 200 });
    return new Response("not found", { status: 404 });
  };
  const collected = await collectSnapshot(goEnv, goFetch, new Date("2026-12-03T00:00:00Z"));
  assert.equal(collected.snapshot.schema, 9);
  assert.equal(collected.snapshot.docs.mode, "console");
  assert.ok(collected.snapshot.docs.requests["Kimi K3"]);
  assert.ok(collected.snapshot.docs.pricing["Grok 4.7 (context > 200K tokens)"]);
  assert.equal(collected.snapshot.api.catalog.length, 12);

  const zenEnv = {
    STATE: new FakeKV(),
    OPENCODE_ZEN_DOCS_URL: "https://live.test/docs/zen/",
    OPENCODE_ZEN_MODELS_URL: "https://live.test/inference/v1/models",
    OPENCODE_ZEN_URL: "https://live.test/console/zen",
  };
  const zenFetch = async (url) => {
    if (url === zenEnv.OPENCODE_ZEN_DOCS_URL) return new Response(zenDocsHtml, { status: 200 });
    if (url === zenEnv.OPENCODE_ZEN_MODELS_URL) return new Response(zenApiText, { status: 200 });
    if (url === zenEnv.OPENCODE_ZEN_URL) return new Response(zenLandingHtml, { status: 200 });
    return new Response("not found", { status: 404 });
  };
  const zenResult = await runZenWatch(zenEnv, { fetchImpl: zenFetch, now: new Date("2026-12-03T00:00:00Z") });
  assert.equal(zenResult.status, "bootstrapped");
  assert.equal(zenResult.snapshot.schema, 2);
  assert.equal(Object.keys(zenResult.snapshot.landing.models).length, 5);
  assert.equal(zenResult.snapshot.api.catalog.length, 24);
});

test("Go and Zen hot validation refreshes economics without full snapshot churn and preserves degraded last-good time", async () => {
  for (const kind of ["go", "zen"]) {
    const go = kind === "go";
    const env = {
      STATE: new FakeKV(),
      OPENCODE_GO_URL: "https://test.invalid/go",
      OPENCODE_DOCS_URL: "https://test.invalid/go-docs",
      OPENCODE_GO_MODELS_URL: "https://test.invalid/go-api",
      OPENCODE_ZEN_URL: "https://test.invalid/zen",
      OPENCODE_ZEN_DOCS_URL: "https://test.invalid/zen-docs",
      OPENCODE_ZEN_MODELS_URL: "https://test.invalid/zen-api",
      NOTIFY_ON_BOOTSTRAP: "false",
    };
    const rich = go ? goApiText : zenApiText;
    const bare = JSON.stringify({object: "list", data: JSON.parse(rich).data.map(({id, object, owned_by, created}) => ({id, object, owned_by, created}))});
    let body = rich, tag = "rich";
    const fetchImpl = async (url, init = {}) => {
      const api = String(url).endsWith("-api");
      const etag = '"' + (api ? tag : String(url)) + '"';
      if (new Headers(init.headers).get("if-none-match") === etag) return new Response(null, {status: 304, headers: {etag}});
      const html = String(url).endsWith("-docs") ? (go ? docsHtml : zenDocsHtml) : (go ? goHtml : zenLandingHtml);
      return new Response(api ? body : html, {status: 200, headers: {etag}});
    };
    const run = go ? runWatch : runZenWatch;
    const stored = go ? readSnapshot : readZenSnapshot;
    const effective = go ? readEffectiveSnapshot : readEffectiveZenSnapshot;
    const date = (minute) => new Date(Date.UTC(2026, 11, 3, 0, minute));
    await run(env, {fetchImpl, now: date(0)});
    const first = await stored(env);
    assert.equal(first.api.catalogSource, "api");
    await run(env, {fetchImpl, now: date(5)});
    assert.equal((await effective(env)).api.catalogFetchedAt, date(0).toISOString());
    await run(env, {fetchImpl, now: date(10)});
    assert.equal((await stored(env)).checkedAt, first.checkedAt);
    assert.equal((await effective(env)).api.catalogFetchedAt, date(10).toISOString());
    body = bare; tag = "bare";
    await run(env, {fetchImpl, now: date(20)});
    const degraded = await effective(env);
    assert.equal(degraded.api.catalogSource, "last-good");
    assert.equal(degraded.api.catalogFetchedAt, date(10).toISOString());
    assert.equal(degraded.api.catalog.length, first.api.catalog.length);
    await run(env, {fetchImpl, now: date(40)});
    assert.equal((await effective(env)).api.catalogFetchedAt, date(10).toISOString());
    body = rich; tag = "rich";
    await run(env, {fetchImpl, now: date(50)});
    const recovered = await effective(env);
    assert.equal(recovered.api.catalogSource, "api");
    assert.equal(recovered.api.catalogFetchedAt, date(50).toISOString());
  }
});

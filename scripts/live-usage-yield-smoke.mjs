import { enrichGoSnapshot, parseConsoleZenLanding, prepareConsoleZenLanding } from "../src/console-sources.js";
import { parseGoModelsApi } from "../src/go-api.js";
import { parseDocsPage, parseGoPage } from "../src/parsers.js";
import { buildZenSnapshot, parseZenDocs, parseZenModelsApi, validateZenSnapshot } from "../src/zen.js";
import { buildGoUsageYieldRanking, buildZenUsageYieldRanking, usageYieldFor } from "../src/usage-yield.js";
import { validateSnapshot } from "../src/watcher.js";

const URLS = {
  go: process.env.OPENCODE_GO_URL || "https://opencode.ai/console/go",
  goDocs: process.env.OPENCODE_DOCS_URL || "https://opencode.ai/docs/console/go/",
  goModels: process.env.OPENCODE_GO_MODELS_URL || "https://opencode.ai/inference/go/v1/models",
  zen: process.env.OPENCODE_ZEN_URL || "https://opencode.ai/console/zen",
  zenDocs: process.env.OPENCODE_ZEN_DOCS_URL || "https://opencode.ai/docs/zen/",
  zenModels: process.env.OPENCODE_ZEN_MODELS_URL || "https://opencode.ai/inference/v1/models",
};

async function get(url, accept) {
  const response = await fetch(url, {
    headers: {
      accept,
      "user-agent": "opencode-go-watch-live-smoke/4",
      "cache-control": "no-cache",
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  const text = await response.text();
  if (!text.trim()) throw new Error(`${url} returned an empty body`);
  return text;
}

const [goHtml, goDocsHtml, goModelsJson, zenHtml, zenDocsHtml, zenModelsJson] = await Promise.all([
  get(URLS.go, "text/html"),
  get(URLS.goDocs, "text/html"),
  get(URLS.goModels, "application/json"),
  get(URLS.zen, "text/html"),
  get(URLS.zenDocs, "text/html"),
  get(URLS.zenModels, "application/json"),
]);

const checkedAt = new Date().toISOString();
const parsedGo = parseGoPage(goHtml);
const parsedDocs = parseDocsPage(goDocsHtml);
const parsedGoApi = parseGoModelsApi(goModelsJson);
const enriched = enrichGoSnapshot(parsedGo, parsedDocs, parsedGoApi);
const goSnapshot = {
  schema: 9,
  checkedAt,
  sources: { go: URLS.go, docs: URLS.goDocs, api: URLS.goModels },
  sourceState: {},
  go: enriched.go,
  docs: enriched.docs,
  api: { ...parsedGoApi, catalogFetchedAt: checkedAt, catalogSource: "api" },
};
validateSnapshot(goSnapshot);
if (!Array.isArray(goSnapshot.api.catalog) || goSnapshot.api.catalog.length < 10) {
  throw new Error("Go structured API catalog is missing or unexpectedly small");
}
if (parsedDocs.mode !== "console") throw new Error(`Go docs did not enter Console mode: ${parsedDocs.mode}`);
if (!parsedDocs.plans?.["go-plus"] || !parsedDocs.plans?.["go-teams"]) throw new Error("Go docs plan table is incomplete");
if (!(parsedDocs.planPolicy?.fiveHourPercent > 0 && parsedDocs.planPolicy?.weeklyPercent > 0)) throw new Error("Go usage-window policy is incomplete");

const goRankings = Object.fromEntries(["go", "go-plus", "go-teams"].map((plan) => [plan, buildGoUsageYieldRanking(goSnapshot, { plan })]));
for (const [plan, ranking] of Object.entries(goRankings)) {
  if (ranking.plan !== plan) throw new Error(`Go ranking plan mismatch: ${ranking.plan} !== ${plan}`);
  if (ranking.paidEntries.length < 10) throw new Error(`Too few ranked Go paid models for ${plan}: ${ranking.paidEntries.length}`);
  if (ranking.provenance?.freshness !== "snapshot-recent") throw new Error(`Go ${plan} catalog freshness is not recent: ${ranking.provenance?.freshness}`);
  if (!ranking.provenance?.catalogObservedAt) throw new Error(`Go ${plan} provenance lacks catalogObservedAt`);
  for (const entry of ranking.paidEntries) {
    if (!(entry.goCapacityByPlan?.["go"] && entry.goCapacityByPlan?.["go-plus"] && entry.goCapacityByPlan?.["go-teams"])) {
      throw new Error(`Go ${plan} entry ${entry.id} lacks all three plan capacities`);
    }
    if (!(entry.costPerEquivalentRequest > 0 && entry.instantaneousCostPerEquivalentRequest > 0)) {
      throw new Error(`Go ${plan} entry ${entry.id} lacks expected/instant pricing`);
    }
    if ((entry.goCapacity?.promotionMultiplier ?? 1) !== 1) {
      throw new Error(`Go ${plan} entry ${entry.id} invented an allowance promotion multiplier`);
    }
  }
}
const calibration = goRankings.go.calibration;
if (calibration.stats.uniqueWorkloads !== 16) throw new Error(`Expected 16 pinned benchmark shapes, got ${calibration.stats.uniqueWorkloads}`);
if (calibration.currentlyPublished !== false) throw new Error("Calibration incorrectly claims currently published profiles");
if (calibration.stats.sourceProfiles !== 0) throw new Error("Pinned benchmark calibration claims live source profiles");
if (goRankings.go.provenance.workloadCurrentlyPublished !== false) throw new Error("Ranking provenance claims a currently published workload corpus");

const quotaExempt = goRankings.go.entries.filter((entry) => entry.class === "quota-exempt");
for (const entry of quotaExempt) {
  if (entry.rank != null || entry.requestsPerDollar != null) throw new Error(`Quota-exempt model ${entry.name} leaked into paid ranking`);
}

const zenDocs = parseZenDocs(zenDocsHtml);
const zenApi = parseZenModelsApi(zenModelsJson);
const zenLanding = parseConsoleZenLanding(prepareConsoleZenLanding(zenHtml));
const zenSnapshot = buildZenSnapshot(zenDocs, zenApi, zenLanding, checkedAt);
zenSnapshot.api = { ...zenSnapshot.api, catalogFetchedAt: checkedAt, catalogSource: "api" };
validateZenSnapshot(zenSnapshot);
const zenRanking = buildZenUsageYieldRanking(zenSnapshot, goSnapshot);
if (zenRanking.paidEntries.length < 20) throw new Error(`Too few ranked Zen paid models: ${zenRanking.paidEntries.length}`);
for (const entry of zenRanking.freeEntries) {
  if (entry.rank != null || entry.requestsPerDollar != null || entry.class !== "free-limited-unknown") {
    throw new Error(`Free Zen model ${entry.name} was assigned invented paid/infinite capacity`);
  }
}
if (!(zenRanking.provenance?.catalogObservedAt)) throw new Error("Zen ranking provenance lacks catalogObservedAt");
const zenTypes = new Set(zenSnapshot.api.catalog.map((model) => model.type));
for (const type of ["chat", "embedding", "decision", "image"]) if (!zenTypes.has(type)) throw new Error(`Zen catalog missing ${type} type`);
const zenEmbedding = zenSnapshot.api.catalog.find((model) => model.type === "embedding");
if (!zenEmbedding?.canonicalId || !zenEmbedding?.cost) throw new Error("Zen embedding catalog lacks canonical identity or raw cost");

const unrankedZen = zenRanking.unrankedEntries.map((entry) => ({ name: entry.name, warnings: entry.warnings }));
if (unrankedZen.length > 5) throw new Error(`Unexpectedly many Zen paid models are unranked: ${JSON.stringify(unrankedZen)}`);

const goBest = goRankings.go.paidEntries[0];
const zenBest = zenRanking.paidEntries[0];
const output = {
  event: "usage-yield.live-smoke",
  checkedAt,
  calibration: { shapes: calibration.stats.uniqueWorkloads, currentlyPublished: calibration.currentlyPublished, sourceProfiles: calibration.stats.sourceProfiles },
  go: {
    chartModels: Object.keys(goSnapshot.go.chart).length,
    apiModels: goSnapshot.api.modelIds.length,
    catalogModels: goSnapshot.api.catalog.length,
    docsMode: goSnapshot.docs.mode,
    requests: Object.keys(goSnapshot.docs.requests).length,
    pricedRows: Object.keys(goSnapshot.docs.pricing).length,
    plans: Object.keys(goRankings),
    rankedPaid: goRankings.go.paidEntries.length,
    quotaExempt: quotaExempt.length,
    best: goBest ? { id: goBest.id, name: goBest.name, rank: goBest.rank, monthlyEquivalentRequests: goBest.goCapacity?.monthlyEquivalentRequests } : null,
  },
  zen: {
    landingModels: Object.keys(zenLanding.models).length,
    landingOffers: zenLanding.offers.length,
    apiModels: Object.keys(zenSnapshot.models).length,
    catalogModels: zenSnapshot.api.catalog.length,
    types: [...zenTypes].sort(),
    free: zenRanking.freeEntries.length,
    rankedPaid: zenRanking.paidEntries.length,
    unrankedPaid: unrankedZen,
    best: zenBest ? { id: zenBest.id, name: zenBest.name, rank: zenBest.rank, requestsPerDollar: zenBest.requestsPerDollar } : null,
  },
};

if (process.env.WATCHER_URL) {
  const base = process.env.WATCHER_URL.replace(/\/+$/, "");
  const fetchJson = async (path) => {
    const response = await fetch(base + path, { headers: { accept: "application/json", "user-agent": "opencode-go-watch-live-smoke/4" }, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
    return response.json();
  };
  output.deployment = {};
  for (const plan of ["go", "go-plus", "go-teams"]) {
    const ranking = await fetchJson(`/usage-yield?plan=${plan}`);
    if (ranking.plan !== plan) throw new Error(`Deployed /usage-yield?plan=${plan} returned plan ${ranking.plan}`);
    output.deployment[`plan:${plan}`] = { paidEntries: ranking.paidEntries?.length ?? 0, freshness: ranking.provenance?.freshness ?? null };
  }
  const catalog = await fetchJson("/catalog");
  if (!Array.isArray(catalog.models)) throw new Error("Deployed /catalog lacks models[]");
  if (!catalog.provenance?.catalogObservedAt) throw new Error("Deployed /catalog lacks provenance.catalogObservedAt");
  output.deployment.catalog = { models: catalog.models.length, stale: catalog.stale, catalogSource: catalog.provenance.catalogSource, catalogObservedAt: catalog.provenance.catalogObservedAt };
  const zenCatalog = await fetchJson("/zen/catalog");
  if (!Array.isArray(zenCatalog.models)) throw new Error("Deployed /zen/catalog lacks models[]");
  output.deployment.zenCatalog = { models: zenCatalog.models.length, stale: zenCatalog.stale };
}

console.log(JSON.stringify(output, null, 2));

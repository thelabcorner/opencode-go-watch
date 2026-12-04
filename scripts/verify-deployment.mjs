// Run from the deployed app container; do not read or print any secrets.
const base = process.env.WATCHER_VERIFY_URL || "http://127.0.0.1:8787";
const plans = ["go", "go-plus", "go-teams"];
async function get(path) {
  const response = await fetch(new URL(path, base), {signal: AbortSignal.timeout(12000)});
  if (!response.ok) throw Error(path + " returned HTTP " + response.status);
  return response.json();
}
function ensure(condition, message) {
  if (!condition) throw Error(message);
}
try {
  const [live, go, zen, goCatalog, zenCatalog, ...rankings] = await Promise.all([
    get("/live"), get("/health"), get("/zen/health"),
    get("/catalog"), get("/zen/catalog"),
    ...plans.map(plan => get("/usage-yield?plan=" + plan)), get("/zen/usage-yield")
  ]);
  ensure(live.ok && go.ok && zen.ok, "Both monitors and process liveness must be healthy");
  for (const [kind, catalog] of [["Go", goCatalog], ["Zen", zenCatalog]]) {
    ensure(catalog.modelCount > 0 && catalog.models.length === catalog.modelCount, kind + " catalog is empty or inconsistent");
    ensure(catalog.stale === false && catalog.provenance?.catalogFreshness === "recent" && catalog.provenance?.catalogSource === "api", kind + " catalog is stale or not API-backed");
    ensure(catalog.models.some(model => model.type === "chat" && model.cost), kind + " has no structured chat pricing");
  }
  ensure(zen.modelCount > 0, "Zen monitor has no populated model baseline");
  for (let i = 0; i < rankings.length; i++) {
    const ranking = rankings[i];
    const kind = plans[i] || "zen";
    ensure(ranking.economicsBasis === "official-console-catalog" && ranking.provenance?.stale === false, kind + " ranking is not fresh Console economics");
    ensure(Array.isArray(ranking.paidEntries) && ranking.paidEntries.length > 0, kind + " has no comparable paid chat models");
    if (i < plans.length) ensure(ranking.plan === kind, kind + " ranking uses the wrong plan");
  }
  console.log(JSON.stringify({ok: true, goModels: goCatalog.modelCount, zenModels: zenCatalog.modelCount, zenFreeModels: zen.freeCount, goValidatedAt: goCatalog.provenance.catalogObservedAt, zenValidatedAt: zenCatalog.provenance.catalogObservedAt, rankedPaid: Object.fromEntries(rankings.map((ranking, i) => [plans[i] || "zen", ranking.paidEntries.length]))}));
} catch (error) {
  console.error("Deployment readiness failed: " + error.message);
  process.exitCode = 1;
}

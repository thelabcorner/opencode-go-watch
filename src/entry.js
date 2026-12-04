import worker from "./index.js";
import { readEffectiveSnapshot } from "./watcher.js";
import { readEffectiveZenSnapshot } from "./zen.js";
import { buildGoUsageYieldRanking, buildZenUsageYieldRanking } from "./usage-yield.js";
import { GO_PLANS, hasUsablePricing, isFree, isQuotaExempt } from "./console-economics.js";
import { usageValueRankScript } from "./usage-value-rank.js";

const TELEGRAM_CHAT_ID_KEY = "telegram:chat_id:v1";
const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; img-src https://models.dev; connect-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
    },
  });
}

function notFound() {
  return json({ error: "not found" }, 404);
}

const CATALOG_STALE_MS = 30 * 60 * 1000;

function publicJson(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=60",
      ...SECURITY_HEADERS,
    },
  });
}

function catalogProvenance(snapshot, now) {
  const checked = Date.parse(snapshot?.checkedAt ?? "");
  const catalogFetchedRaw = snapshot?.api?.catalogFetchedAt ?? null;
  const catalogFetched = Date.parse(catalogFetchedRaw ?? "");
  const catalogSource = snapshot?.api?.catalogSource ?? "unknown";
  const hasCatalog = Array.isArray(snapshot?.api?.catalog);
  const catalogKnown = Number.isFinite(catalogFetched) && catalogFetched > 0;
  const catalogAgeMs = catalogKnown ? Math.max(0, now.getTime() - catalogFetched) : null;
  const catalogFreshness = !hasCatalog
    ? "unavailable"
    : catalogSource === "last-good"
      ? "stale"
      : !catalogKnown
        ? "unknown"
        : catalogAgeMs > CATALOG_STALE_MS ? "stale" : "recent";
  const snapshotStale = !Number.isFinite(checked) || now.getTime() - checked > CATALOG_STALE_MS;
  const catalogState = !hasCatalog ? "unavailable" : catalogSource === "last-good" ? "last-good" : catalogSource;
  const stale = catalogFreshness !== "recent";
  return {
    checkedAt: snapshot?.checkedAt ?? null,
    semanticCheckedAt: snapshot?.validation?.semanticCheckedAt ?? snapshot?.checkedAt ?? null,
    generatedAt: now.toISOString(),
    stale,
    snapshotStale,
    catalogStale: stale,
    catalogFreshness,
    catalogState,
    staleReason: stale
      ? catalogState === "last-good" ? "last-good-catalog"
        : catalogFreshness === "unknown" ? "unknown-catalog-time"
          : "catalog-age"
      : null,
    staleAfterMs: CATALOG_STALE_MS,
    sources: snapshot?.sources ?? {},
    catalogSource,
    catalogFetchedAt: catalogFetchedRaw,
    catalogObservedAt: catalogKnown ? new Date(catalogFetched).toISOString() : null,
    catalogAgeMs,
    sourceValidatedAt: snapshot?.validation?.sourceValidatedAt ?? null,
    catalogValidatedAt: snapshot?.validation?.catalogValidatedAt ?? null,
    catalogLastGoodAt: snapshot?.validation?.catalogLastGoodAt ?? null,
    modelCount: hasCatalog ? snapshot.api.catalog.length : 0,
  };
}

function allowanceInfo(model) {
  const hasMonthlyUsage = Object.prototype.hasOwnProperty.call(model ?? {}, "monthlyUsage");
  if (!hasMonthlyUsage) {
    return { state: "missing", value: null, plans: Object.fromEntries(GO_PLANS.map((plan) => [plan, "missing"])) };
  }
  const value = model.monthlyUsage;
  if (value === null) {
    return { state: "null", value: null, plans: Object.fromEntries(GO_PLANS.map((plan) => [plan, "null"])) };
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      state: "present",
      value,
      plans: Object.fromEntries(GO_PLANS.map((plan) => [plan, Number.isFinite(value[plan]) ? "present" : "missing"])),
    };
  }
  return { state: "unsupported", value: null, plans: Object.fromEntries(GO_PLANS.map((plan) => [plan, "unsupported"])) };
}

function goCatalog(snapshot, now) {
  const privacy = snapshot?.docs?.privacyById ?? {};
  const models = (snapshot?.api?.catalog ?? []).map((model) => {
    const allowance = allowanceInfo(model);
    return {
      id: model.id,
      object: model.object ?? "model",
      canonicalId: model.canonicalId ?? null,
      name: model.name ?? model.id,
      type: model.type ?? "unknown",
      family: model.family ?? null,
      openWeights: model.openWeights ?? null,
      releaseDate: model.releaseDate ?? null,
      lastUpdated: model.lastUpdated ?? null,
      monthlyUsage: allowance.value,
      monthlyUsageState: allowance.state,
      allowanceState: allowance.state,
      allowancePlans: allowance.plans,
      contextLimit: model.contextLimit ?? model.limits?.context ?? null,
      outputLimit: model.limits?.output ?? null,
      limits: model.limits ?? null,
      recommendedApi: model.recommendedApi ?? null,
      apiBaseUrls: model.apiBaseUrls ?? [],
      training: model.training ?? null,
      zdr: model.zdr ?? null,
      limitedRegions: model.limitedRegions ?? null,
      free: privacy[model.id]?.free ?? (hasUsablePricing(model) ? isFree(model) : null),
      quotaExempt: privacy[model.id]?.quotaExempt ?? (hasUsablePricing(model) ? isQuotaExempt(model) : null),
      hasUsablePricing: privacy[model.id]?.hasUsablePricing ?? null,
      cost: model.cost ?? null,
    };
  });
  const provenance = catalogProvenance(snapshot, now);
  return {
    schema: snapshot?.schema ?? null,
    stale: provenance.stale,
    provenance,
    plans: snapshot?.docs?.plans ?? null,
    planRequests: snapshot?.go?.plans ?? null,
    planPolicy: snapshot?.docs?.planPolicy ?? null,
    referenceLimits: snapshot?.docs?.limits ?? null,
    modelCount: models.length,
    models,
  };
}

function zenCatalog(snapshot, now) {
  const catalogById = snapshot?.api?.catalogById ?? {};
  const models = Object.values(snapshot?.models ?? {}).map((model) => {
    const rich = catalogById[model.id] ?? null;
    const canonicalId = model.canonicalId ?? rich?.canonicalId ?? null;
    return {
      id: model.id,
      object: rich?.object ?? "model",
      identity: { id: model.id, canonicalId, object: rich?.object ?? "model", ownedBy: rich?.ownedBy ?? model.ownedBy ?? null, type: model.type ?? rich?.type ?? null },
      canonicalId,
      name: model.name,
      type: model.type ?? rich?.type ?? null,
      family: rich?.family ?? null,
      openWeights: rich?.openWeights ?? null,
      releaseDate: rich?.releaseDate ?? null,
      lastUpdated: rich?.lastUpdated ?? null,
      ownedBy: rich?.ownedBy ?? model.ownedBy ?? null,
      free: Boolean(model.free),
      contextLimit: model.contextLimit ?? rich?.contextLimit ?? null,
      limits: rich?.limits ?? null,
      recommendedApi: rich?.recommendedApi ?? null,
      apiBaseUrls: rich?.apiBaseUrls ?? [],
      hasUsablePricing: model.hasUsablePricing ?? (rich ? hasUsablePricing(rich) : null),
      training: model.training ?? rich?.training ?? null,
      zdr: model.zdr ?? rich?.zdr ?? null,
      limitedRegions: model.limitedRegions ?? rich?.limitedRegions ?? null,
      endpoint: model.endpoint ?? null,
      sdk: model.sdk ?? null,
      pricing: model.pricing ?? [],
      cost: rich?.cost ?? null,
    };
  });
  const provenance = catalogProvenance(snapshot, now);
  return {
    schema: snapshot?.schema ?? null,
    stale: provenance.stale,
    provenance,
    landing: snapshot?.landing ? { offers: snapshot.landing.offers ?? [], models: snapshot.landing.models ?? {} } : null,
    modelCount: models.length,
    models,
  };
}

function authorized(request, env) {
  if (!env.ADMIN_TOKEN) return false;
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const header = request.headers.get("x-admin-token");
  return bearer === env.ADMIN_TOKEN || header === env.ADMIN_TOKEN;
}

function serializableRanking(ranking) {
  if (!ranking) return null;
  const { byKey: _byKey, ...publicRanking } = ranking;
  return publicRanking;
}

function isDashboardPath(pathname) {
  return pathname === "/" || pathname === "/zen" || pathname === "/zen/";
}

async function injectUsageValueRankScript(response) {
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("text/html")) return response;
  const html = await response.text();
  if (html.includes('src="/usage-value-rank.js"')) return new Response(html, response);
  const decorated = html.replace("</head>", '<script src="/usage-value-rank.js" defer></script></head>');
  return new Response(decorated, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export async function telegramSetupLocked(env) {
  if (String(env?.TELEGRAM_CHAT_ID ?? "").trim()) return true;
  if (!env?.STATE) return false;
  return Boolean(String(await env.STATE.get(TELEGRAM_CHAT_ID_KEY) ?? "").trim());
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/usage-value-rank.js") {
      return new Response(usageValueRankScript, {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "public, max-age=300",
          ...SECURITY_HEADERS,
        },
      });
    }

    if (request.method === "GET" && url.pathname === "/usage-yield") {
      const snapshot = await readEffectiveSnapshot(env);
      if (!snapshot) return json({ error: "no Go baseline yet" }, 404);
      const plan = url.searchParams.get("plan") ?? "go";
      if (!GO_PLANS.includes(plan)) return json({ error: "unknown Go plan", plans: GO_PLANS }, 400);
      if (plan !== "go" && !Array.isArray(snapshot?.api?.catalog)) return json({ error: "plan-specific catalog not available" }, 409);
      return publicJson(serializableRanking(buildGoUsageYieldRanking(snapshot, { plan })));
    }

    if (request.method === "GET" && url.pathname === "/zen/usage-yield") {
      const [zenSnapshot, goSnapshot] = await Promise.all([readEffectiveZenSnapshot(env), readEffectiveSnapshot(env)]);
      if (!zenSnapshot) return json({ error: "no Zen baseline yet" }, 404);
      return publicJson(serializableRanking(buildZenUsageYieldRanking(zenSnapshot, goSnapshot)));
    }

    if (request.method === "GET" && url.pathname === "/catalog") {
      const snapshot = await readEffectiveSnapshot(env);
      if (!snapshot) return json({ error: "no Go baseline yet" }, 404);
      return publicJson(goCatalog(snapshot, new Date()));
    }

    if (request.method === "GET" && url.pathname === "/zen/catalog") {
      const snapshot = await readEffectiveZenSnapshot(env);
      if (!snapshot) return json({ error: "no Zen baseline yet" }, 404);
      return publicJson(zenCatalog(snapshot, new Date()));
    }

    if (request.method === "POST" && url.pathname === "/telegram/setup") {
      // A configured environment variable can be rejected without touching KV.
      if (String(env?.TELEGRAM_CHAT_ID ?? "").trim()) return notFound();

      // Preserve the existing admin-auth boundary before consulting persisted
      // setup state, so unauthenticated scans cannot amplify KV reads.
      if (authorized(request, env) && await telegramSetupLocked(env)) return notFound();
    }

    // index.js owns dashboard rendering. The production entry only layers on the
    // rank-order enhancer after the complete V2 leaderboard is already present,
    // so the client reuses the exact derived rank instead of recalculating economics.
    const response = await worker.fetch(request, env);
    if (request.method === "GET" && isDashboardPath(url.pathname)) return injectUsageValueRankScript(response);
    return response;
  },

  scheduled(controller, env, ctx) {
    return worker.scheduled(controller, env, ctx);
  },
};
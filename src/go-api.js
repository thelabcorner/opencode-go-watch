import { buildConsoleCatalog, catalogById } from "./console-sources.js";

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
  return out;
}

function stableJson(value) {
  return JSON.stringify(stableValue(value));
}

function firstDifference(before, after, radius = 140) {
  const a = String(before ?? "");
  const b = String(after ?? "");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const start = Math.max(0, i - radius);
  return {
    before: a.slice(start, Math.min(a.length, i + radius)) || "",
    after: b.slice(start, Math.min(b.length, i + radius)) || "",
  };
}

function semanticModel(item) {
  return {
    id: item.id.trim(),
    object: typeof item.object === "string" ? item.object : null,
    ownedBy: typeof item.owned_by === "string" ? item.owned_by : null,
  };
}

const SEMANTIC_MODEL_KEYS = new Set([
  "id", "object", "created", "owned_by", "name", "canonical_id", "type", "family",
  "open_weights", "release_date", "last_updated", "limit", "cost", "api", "recommended_api", "go",
]);

function modelExtras(item) {
  const extras = {};
  for (const [key, value] of Object.entries(item)) {
    // OpenCode's models handler intentionally stamps `created` with Date.now() on
    // every request. It is transport noise, not a model-catalog transition.
    if (SEMANTIC_MODEL_KEYS.has(key)) continue;
    extras[key] = stableValue(value);
  }
  return extras;
}

export function parseGoModelsApi(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? ""));
  } catch {
    throw new Error("Go models API returned invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.data)) {
    throw new Error("Go models API response is missing data[]");
  }
  if (parsed.object != null && parsed.object !== "list") {
    throw new Error(`Go models API returned unexpected object type ${JSON.stringify(parsed.object)}`);
  }

  const malformed = parsed.data.filter((item) => !item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim());
  if (malformed.length) throw new Error(`Go models API returned ${malformed.length} malformed model entr${malformed.length === 1 ? "y" : "ies"}`);

  const models = parsed.data.map(semanticModel).sort((a, b) => a.id.localeCompare(b.id));
  const modelIds = models.map((model) => model.id);
  if (new Set(modelIds).size !== modelIds.length) throw new Error("Go models API returned duplicate model IDs");

  const perModelExtras = parsed.data
    .map((item) => [item.id.trim(), modelExtras(item)])
    .filter(([, extras]) => Object.keys(extras).length)
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const envelopeExtras = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "object" || key === "data") continue;
    envelopeExtras[key] = stableValue(value);
  }
  const monitorStructure = stableJson({ envelope: envelopeExtras, models: perModelExtras });
  // The current Console catalog carries structured economics alongside the legacy
  // identity fields. Decode it only when the response actually looks enriched, so
  // old/degraded OpenAI-shaped catalogs remain readable instead of becoming a
  // false outage. Decoder failures for a genuinely enriched catalog fail closed.
  const enriched = parsed.data.some((item) => item && typeof item === "object" && (item.cost || item.go));
  const catalog = enriched ? buildConsoleCatalog(parsed, { kind: "go" }) : null;
  return {
    object: parsed.object ?? null,
    models,
    modelIds,
    monitorStructure,
    ...(catalog ? { catalog, catalogById: catalogById(catalog) } : {}),
  };
}

export function prepareGoModelsApi(text) {
  const api = parseGoModelsApi(text);
  // Fingerprint the canonical semantic projection. This is deliberately not a hash
  // of the raw response because `created` changes on every OpenCode GET.
  return {
    api,
    fingerprintSource: stableJson({ models: api.models, catalog: api.catalog ?? null, monitorStructure: api.monitorStructure }),
  };
}

function modelMap(api) {
  return new Map((api?.models ?? []).map((model) => [model.id, model]));
}

function catalogMap(api) {
  if (api?.catalogById) return new Map(Object.entries(api.catalogById));
  if (Array.isArray(api?.catalog)) return new Map(api.catalog.map((model) => [model.id, model]));
  return new Map();
}

function flattenCost(value, prefix = "", out = {}) {
  if (value == null || typeof value !== "object") {
    out[prefix || "value"] = value;
    return out;
  }
  if (Array.isArray(value)) {
    if (!value.length) out[prefix || "value"] = [];
    for (let index = 0; index < value.length; index++) flattenCost(value[index], `${prefix}[${index}]`, out);
    return out;
  }
  const keys = Object.keys(value).sort();
  if (!keys.length) out[prefix || "value"] = {};
  for (const key of keys) flattenCost(value[key], prefix ? `${prefix}.${key}` : key, out);
  return out;
}

function costChanges(key, before, after) {
  const oldCost = flattenCost(before);
  const newCost = flattenCost(after);
  const changes = [];
  const paths = new Set([...Object.keys(oldCost), ...Object.keys(newCost)]);
  for (const path of [...paths].sort()) {
    const oldValue = oldCost[path] ?? null;
    const newValue = newCost[path] ?? null;
    if (oldValue === newValue) continue;
    changes.push({ type: "go_api_model_changed", key, field: `cost.${path}`, before: oldValue, after: newValue });
    if (changes.length >= 32) {
      return [{ type: "go_api_model_changed", key, field: "cost", before: stableJson(before), after: stableJson(after) }];
    }
  }
  return changes;
}

function catalogFieldChanges(key, before, after) {
  if (!before || !after) return [];
  const changes = [];
  const scalarFields = ["canonicalId", "name", "type", "family", "openWeights", "releaseDate", "lastUpdated", "recommendedApi", "contextLimit", "training", "zdr", "limitedRegions"];
  for (const field of scalarFields) {
    const oldValue = before[field] ?? null;
    const newValue = after[field] ?? null;
    if (oldValue !== newValue) changes.push({ type: "go_api_model_changed", key, field, before: oldValue, after: newValue });
  }
  const oldBaseUrls = Array.isArray(before.apiBaseUrls) ? before.apiBaseUrls.join(", ") : "";
  const newBaseUrls = Array.isArray(after.apiBaseUrls) ? after.apiBaseUrls.join(", ") : "";
  if (oldBaseUrls !== newBaseUrls) changes.push({ type: "go_api_model_changed", key, field: "apiBaseUrls", before: oldBaseUrls || null, after: newBaseUrls || null });
  for (const plan of ["go", "go-plus", "go-teams"]) {
    const oldValue = before.monthlyUsage?.[plan] ?? null;
    const newValue = after.monthlyUsage?.[plan] ?? null;
    if (oldValue !== newValue) changes.push({ type: "go_api_model_changed", key, field: `monthlyUsage.${plan}`, before: oldValue, after: newValue });
  }
  changes.push(...costChanges(key, before.cost ?? null, after.cost ?? null));
  return changes;
}

export function diffGoModelsApi(beforeApi, afterApi) {
  // Missing beforeApi is a schema/configuration migration. Seed the new catalog
  // silently rather than announcing the entire current catalog as newly launched.
  if (!beforeApi || !afterApi) return [];

  const changes = [];
  const before = modelMap(beforeApi);
  const after = modelMap(afterApi);
  const beforeCatalog = catalogMap(beforeApi);
  const afterCatalog = catalogMap(afterApi);
  const ids = new Set([...before.keys(), ...after.keys()]);
  for (const id of [...ids].sort((a, b) => a.localeCompare(b))) {
    const oldModel = before.get(id);
    const newModel = after.get(id);
    if (!oldModel) {
      changes.push({ type: "go_api_model_added", key: id, after: newModel });
      continue;
    }
    if (!newModel) {
      changes.push({ type: "go_api_model_removed", key: id, before: oldModel });
      continue;
    }
    for (const field of ["object", "ownedBy"]) {
      const oldValue = oldModel[field] ?? null;
      const newValue = newModel[field] ?? null;
      if (oldValue !== newValue) changes.push({ type: "go_api_model_changed", key: id, field, before: oldValue, after: newValue });
    }
    changes.push(...catalogFieldChanges(id, beforeCatalog.get(id), afterCatalog.get(id)));
  }

  // Unknown residual attributes are independent of known economic fields. Emit
  // them even when a known field also changed so a future source dimension does
  // not disappear behind a concurrent price update.
  if (beforeApi.monitorStructure !== afterApi.monitorStructure) {
    changes.push({
      type: "go_api_unclassified_change",
      source: "go_api",
      ...firstDifference(beforeApi.monitorStructure, afterApi.monitorStructure),
    });
  }
  if (beforeApi.catalogSource === "api" && afterApi.catalogSource === "last-good") {
    changes.push({ type: "go_api_catalog_degraded", source: "go_api", before: "structured", after: "last-good" });
  } else if (beforeApi.catalogSource === "last-good" && afterApi.catalogSource === "api") {
    changes.push({ type: "go_api_catalog_recovered", source: "go_api", before: "last-good", after: "structured" });
  }
  return changes;
}

/**
 * Preserve the last fully structured Console catalog when the public API briefly
 * degrades to bare OpenAI-shaped model rows. A model-identity change while the
 * structured payload is absent is not safe to reinterpret: fail closed so the
 * previous baseline and its economics remain authoritative.
 */
export function preserveGoApiEconomics(next, previous, now = new Date()) {
  if (!next) return next;
  if (Array.isArray(next.catalog) && next.catalog.length) {
    return { ...next, catalogFetchedAt: now.toISOString(), catalogSource: "api" };
  }
  const previousCatalog = previous?.catalog;
  if (!Array.isArray(previousCatalog) || !previousCatalog.length) return next;
  const sameIds = Array.isArray(next.modelIds) && Array.isArray(previous.modelIds)
    && next.modelIds.length === previous.modelIds.length
    && next.modelIds.every((id, index) => id === previous.modelIds[index]);
  if (!sameIds) {
    throw new Error("Go models API lost structured economics while model identity changed; preserving the last verified catalog baseline");
  }
  return {
    ...next,
    catalog: previousCatalog,
    catalogById: previous.catalogById ?? catalogById(previousCatalog),
    catalogFetchedAt: previous.catalogFetchedAt ?? previous.checkedAt ?? null,
    catalogSource: "last-good",
    catalogDegradedAt: next.catalogDegradedAt ?? now.toISOString(),
  };
}

export function isGoApiChange(change) {
  return String(change?.type ?? "").startsWith("go_api_");
}

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmt(value) {
  if (value == null || value === "") return "none";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function checkedAt(snapshot, timeZone) {
  const date = new Date(snapshot?.checkedAt ?? Date.now());
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "short",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function apiFieldLabel(field) {
  return ({
    canonicalId: "canonical ID",
    name: "display name",
    type: "model type",
    family: "family",
    openWeights: "open weights",
    releaseDate: "release date",
    lastUpdated: "last updated",
    recommendedApi: "recommended API",
    contextLimit: "context limit",
    apiBaseUrls: "API base URLs",
    training: "training",
    zdr: "ZDR",
    limitedRegions: "limited regions",
    "monthlyUsage.go": "Go monthly usage USD",
    "monthlyUsage.go-plus": "Go Plus monthly usage USD",
    "monthlyUsage.go-teams": "Go Teams monthly usage USD",
  })[field] ?? field;
}

function apiHeadline(changes) {
  const types = new Set(changes.map((change) => change.type));
  if (types.has("go_api_unclassified_change")) return "🟡 <b>OPENCODE GO · API UNCLASSIFIED CHANGE</b>";
  if (types.has("go_api_catalog_degraded")) return "🟠 <b>OPENCODE GO · API ECONOMICS DEGRADED</b>";
  if (types.has("go_api_catalog_recovered")) return "🟢 <b>OPENCODE GO · API ECONOMICS RECOVERED</b>";
  if (types.has("go_api_model_removed")) return "🚫 <b>OPENCODE GO · API MODEL REMOVED</b>";
  if (types.has("go_api_model_added")) return "🛰️ <b>OPENCODE GO · API MODEL ADDED</b>";
  return "🧬 <b>OPENCODE GO · API MODEL METADATA CHANGED</b>";
}

export function buildGoApiChangeMessages(changes, snapshot, timeZone = "America/Chicago") {
  if (!changes?.length) return [];
  const lines = [];
  for (const change of changes) {
    if (change.type === "go_api_model_added") {
      lines.push(`➕ <code>opencode/${esc(change.key)}</code>${change.after?.ownedBy ? ` · ${esc(change.after.ownedBy)}` : ""}`);
    } else if (change.type === "go_api_model_removed") {
      lines.push(`➖ <code>opencode/${esc(change.key)}</code>${change.before?.ownedBy ? ` · ${esc(change.before.ownedBy)}` : ""}`);
    } else if (change.type === "go_api_model_changed") {
      lines.push(`🔁 <code>opencode/${esc(change.key)}</code> · ${esc(apiFieldLabel(change.field))}: <code>${esc(fmt(change.before))} → ${esc(fmt(change.after))}</code>`);
    } else if (change.type === "go_api_unclassified_change") {
      lines.push(`Before  <code>${esc(change.before || "none")}</code>`);
      lines.push(`After   <code>${esc(change.after || "none")}</code>`);
    } else if (change.type === "go_api_catalog_degraded") {
      lines.push("Structured Console economics temporarily missing; preserving the last verified catalog.");
    } else if (change.type === "go_api_catalog_recovered") {
      lines.push("Structured Console economics restored from the models API.");
    }
  }
  const catalogCount = snapshot?.api?.modelIds?.length ?? snapshot?.api?.models?.length ?? 0;
  const body = lines.slice(0, 24);
  if (lines.length > body.length) body.push(`…and ${lines.length - body.length} more`);
  return [
    `${apiHeadline(changes)}\n━━━━━━━━━━━━━━━━━━━━\n${body.join("\n")}\n\n📚 Catalog  <b>${catalogCount}</b> models\n🕒 ${esc(checkedAt(snapshot, timeZone))}`,
  ];
}

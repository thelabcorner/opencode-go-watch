import { decodeConsoleCatalog, isFree, isQuotaExempt, hasUsablePricing } from "./console-economics.js";
import { canonicalMonitoredHtml, normalizeSpace, textContent } from "./html.js";

const UNLIMITED_RE = /^(?:∞|infinity|unlimited)$/i;
const MONEY_RE = /^\$\s*([\d,.]+)$/;
const TABLE_MARKER_RE = /\bdata-layer\s*=\s*["']model-table["']/i;
const MODEL_ROW_RE = /<tr\b[^>]*\bdata-model\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi;
const ALLOWANCE_START_RE = /<span\b(?=[^>]*\bdata-layer\s*=\s*["']allowance["'])[^>]*>/gi;
const TD_START_RE = /<td\b[^>]*>/gi;
const GO_PLANS = ["go", "go-plus", "go-teams"];

function attr(tag, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(String(tag ?? ""));
  return match ? normalizeSpace(match[1] ?? match[2] ?? match[3]) : null;
}

function balancedElementEnd(source, start, tagName) {
  const re = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "gi");
  re.lastIndex = start;
  let depth = 0;
  let match;
  while ((match = re.exec(source)) !== null) {
    if (/^<\s*\//.test(match[0])) depth--;
    else depth++;
    if (depth === 0) return re.lastIndex;
  }
  return -1;
}

function tableSlice(source) {
  const marker = TABLE_MARKER_RE.exec(source);
  if (!marker) return null;
  const open = source.lastIndexOf("<table", marker.index);
  const close = source.indexOf("</table>", marker.index);
  if (open < 0 || close < 0) return null;
  return { html: source.slice(open, close + 8), start: open };
}

function rowsOf(tableHtml) {
  const rows = [];
  MODEL_ROW_RE.lastIndex = 0;
  let match;
  while ((match = MODEL_ROW_RE.exec(tableHtml)) !== null) {
    const id = normalizeSpace(match[1] ?? match[2] ?? match[3]);
    if (id) rows.push({ index: match.index, id });
  }
  return rows;
}

function rowSegments(tableHtml) {
  const rows = rowsOf(tableHtml);
  return rows.map((row, index) => ({
    ...row,
    html: tableHtml.slice(row.index, index + 1 < rows.length ? rows[index + 1].index : tableHtml.length),
  }));
}

function slotText(fragment, layer) {
  const re = new RegExp(`<span\\b(?=[^>]*\\bdata-layer\\s*=\\s*["']${layer}["'])[^>]*>([\\s\\S]*?)<\\/span>`, "i");
  return normalizeSpace(textContent(re.exec(String(fragment ?? ""))?.[1] ?? ""));
}

function slotTitle(fragment, layer) {
  const re = new RegExp(`<span\\b(?=[^>]*\\bdata-layer\\s*=\\s*["']${layer}["'])[^>]*>`, "i");
  return attr(re.exec(String(fragment ?? ""))?.[0] ?? "", "title");
}

function parseIntegerLoose(value) {
  const matches = [...String(value ?? "").matchAll(/[\d,]+/g)].map((match) => Number(match[0].replaceAll(",", "")));
  const finite = matches.filter((number) => Number.isSafeInteger(number));
  return finite.length ? finite.at(-1) : null;
}

function requestState(value) {
  const source = normalizeSpace(value);
  if (UNLIMITED_RE.test(source)) return { kind: "unlimited", value: null, unlimited: true };
  const parsed = parseIntegerLoose(source);
  if (parsed != null) return { kind: "finite", value: parsed, unlimited: false };
  return { kind: "invalid", value: null, unlimited: false, raw: source };
}

function moneyState(value) {
  const source = normalizeSpace(value);
  // Absence of a price/allowance is not affirmative infinity evidence. Only an
  // explicit infinity token can establish the unlimited dimension.
  if (!source) return { kind: "empty", value: null, unlimited: false };
  if (UNLIMITED_RE.test(source)) return { kind: "unlimited", value: null, unlimited: true };
  if (/^free$/i.test(source)) return { kind: "finite", value: 0, unlimited: false };
  if (!source.replace(/not\s+listed/ig, "").replace(/[-—–\s]/g, "")) return { kind: "empty", value: null, unlimited: false };
  const exact = MONEY_RE.exec(source);
  if (exact) return { kind: "finite", value: Number(exact[1].replaceAll(",", "")), unlimited: false };
  const matches = [...source.matchAll(/\$\s*([\d,.]+)/g)];
  if (matches.length) return { kind: "finite", value: Number(matches.at(-1)[1].replaceAll(",", "")), unlimited: false };
  return { kind: "invalid", value: null, unlimited: false, raw: source };
}

function allowanceCells(segment) {
  const cells = {};
  TD_START_RE.lastIndex = 0;
  let td;
  while ((td = TD_START_RE.exec(segment)) !== null) {
    const type = attr(td[0], "data-allowance-type");
    if (!type) continue;
    const end = balancedElementEnd(segment, td.index, "td");
    const cell = segment.slice(td.index, end >= 0 ? end : segment.length);
    ALLOWANCE_START_RE.lastIndex = 0;
    const starts = [];
    let span;
    while ((span = ALLOWANCE_START_RE.exec(cell)) !== null) starts.push({ index: span.index, tag: span[0] });
    const values = {};
    for (const start of starts) {
      const plan = attr(start.tag, "data-plan");
      if (!plan) continue;
      const close = balancedElementEnd(cell, start.index, "span");
      values[plan] = normalizeSpace(textContent(cell.slice(start.index, close >= 0 ? close : cell.length)));
    }
    cells[type] = values;
  }
  return cells;
}

function regionUrl(fragment) {
  const policy = /<a\b([^>]*)>\s*limited\s+regions\s*<\/a>/i.exec(String(fragment ?? ""));
  if (!policy) return null;
  return attr(policy[1], "href");
}

function rowMonitor(tableHtml) {
  const items = rowSegments(tableHtml).map((row) => canonicalMonitoredHtml(row.html, { dropSvg: true, includeText: true }));
  items.sort();
  let rest = "";
  let cursor = 0;
  for (const row of rowSegments(tableHtml)) {
    rest += tableHtml.slice(cursor, row.index);
    cursor = row.index + row.html.length;
  }
  rest += tableHtml.slice(cursor);
  const shell = canonicalMonitoredHtml(rest, { dropSvg: true, includeText: true });
  return `${shell}\n--items--\n${items.join("\n")}`.trim();
}

export function isConsoleGoLanding(html) {
  const source = String(html ?? "");
  return TABLE_MARKER_RE.test(source) && /\bdata-allowance-type\b/i.test(source) && /\bdata-plan\b/i.test(source);
}

export function isConsoleZenLanding(html) {
  const source = String(html ?? "");
  return TABLE_MARKER_RE.test(source) && /\bdata-price-type\b/i.test(source) && /\bdata-model\b/i.test(source);
}

export function prepareConsoleGoLanding(html) {
  const source = String(html ?? "");
  const slice = tableSlice(source);
  if (!slice) throw new Error("Console Go landing parser could not locate the model table");
  const monitorStructure = rowMonitor(slice.html);
  return {
    mode: "console",
    chartHtml: slice.html,
    chartStart: slice.start,
    promoBanner: null,
    monitorStructure,
    fingerprintSource: monitorStructure,
  };
}

export function parseConsoleGoLanding(prepared) {
  const tableHtml = String(prepared?.chartHtml ?? "");
  const chart = {};
  const plans = Object.fromEntries(GO_PLANS.map((plan) => [plan, {}]));
  const models = {};

  for (const row of rowSegments(tableHtml)) {
    const name = slotTitle(row.html, "model-name") ?? slotText(row.html, "model-name");
    if (!name) throw new Error(`Console Go landing row ${JSON.stringify(row.id)} has no model name`);
    if (Object.hasOwn(chart, name)) throw new Error(`Console Go landing has duplicate model ${JSON.stringify(name)}`);

    const cells = allowanceCells(row.html);
    const requestCells = cells.requests ?? {};
    const usageCells = cells.usage ?? {};
    const goRequests = requestState(requestCells.go);
    if (goRequests.kind === "invalid") throw new Error(`Console Go landing row ${JSON.stringify(name)} has an invalid Go request estimate`);
    const goUsage = moneyState(usageCells.go);
    if (goUsage.kind === "invalid") throw new Error(`Console Go landing row ${JSON.stringify(name)} has an invalid Go monthly allowance`);
    if (goUsage.kind !== "empty" && (goRequests.kind === "unlimited") !== (goUsage.kind === "unlimited")) {
      throw new Error(`Console Go landing row ${JSON.stringify(name)} has conflicting request and allowance states`);
    }

    const plusRequests = requestCells["go-plus"] ? requestState(requestCells["go-plus"]) : null;
    const plusUsage = usageCells["go-plus"] ? moneyState(usageCells["go-plus"]) : null;
    if ((plusRequests && plusRequests.kind === "invalid") || (plusUsage && plusUsage.kind === "invalid")) {
      throw new Error(`Console Go landing row ${JSON.stringify(name)} has an invalid Go Plus estimate`);
    }
    if (plusRequests && plusUsage && plusUsage.kind !== "empty" && (plusRequests.kind === "unlimited") !== (plusUsage.kind === "unlimited")) {
      throw new Error(`Console Go landing row ${JSON.stringify(name)} has conflicting Go Plus request and allowance states`);
    }

    const notes = slotText(row.html, "model-note") || null;
    const isNew = /^new$/i.test(slotText(row.html, "new"));
    const bonus = parseBonusFromRow(row.html);
    const unlimited = goRequests.kind === "unlimited";
    chart[name] = {
      requests5h: unlimited ? null : goRequests.value,
      baseRequests5h: null,
      monthlyAllowanceUsd: goUsage.kind === "unlimited" ? null : goUsage.value,
      baseMonthlyAllowanceUsd: null,
      bonus,
      regionUrl: regionUrl(row.html),
      limitState: goRequests.kind,
      limitEvidence: goRequests.kind === "unlimited" ? "chart_explicit_text" : "chart_numeric",
      unlimited,
      ...(plusRequests ? {
        plusRequests5h: plusRequests.kind === "unlimited" ? null : plusRequests.value,
        plusMonthlyAllowanceUsd: plusUsage?.kind === "unlimited" ? null : plusUsage?.value ?? null,
        plusLimitState: plusRequests.kind,
        plusLimitEvidence: plusRequests.kind === "unlimited" ? "chart_explicit_text" : "chart_numeric",
      } : {}),
    };

    for (const plan of GO_PLANS) {
      const request = requestCells[plan] ? requestState(requestCells[plan]) : null;
      const usage = usageCells[plan] ? moneyState(usageCells[plan]) : null;
      if (!request && !usage) continue;
      plans[plan][row.id] = {
        requests5h: request?.kind === "unlimited" ? null : request?.value ?? null,
        monthlyAllowanceUsd: usage?.kind === "unlimited" ? null : usage?.value ?? null,
        limitState: request?.kind ?? usage?.kind ?? "unknown",
        unlimited: request?.kind === "unlimited" || usage?.kind === "unlimited",
      };
    }
    models[row.id] = { id: row.id, name, notes, isNew, unlimited, plans: Object.fromEntries(GO_PLANS.map((plan) => [plan, plans[plan][row.id] ?? null])) };
  }

  if (!Object.keys(chart).length) throw new Error("Console Go landing parser found no chart models");
  return { chart, plans, models, promoBanner: prepared.promoBanner ?? null, monitorStructure: prepared.monitorStructure };
}

function parseBonusFromRow(fragment) {
  const badge = /<span\b(?=[^>]*\bdata-slot\s*=\s*["']badge["'])[^>]*>([\s\S]*?)<\/span>/i.exec(String(fragment ?? ""));
  if (!badge) return null;
  const match = /^(\d+(?:\.\d+)?)\s*[x×]\s*usage$/i.exec(normalizeSpace(textContent(badge[1])));
  return match ? `${Number(match[1])}x usage` : null;
}

function priceCell(fragment) {
  const source = String(fragment ?? "");
  const list = /<s\b[^>]*>([\s\S]*?)<\/s>/i.exec(source)?.[1] ?? null;
  const current = source.replace(/<s\b[^>]*>[\s\S]*?<\/s>/i, " ");
  return { current: moneyState(textContent(current)), list: list ? moneyState(textContent(list)) : null };
}

export function prepareConsoleZenLanding(html) {
  const source = String(html ?? "");
  const slice = tableSlice(source);
  if (!slice) throw new Error("Console Zen landing parser could not locate the model table");
  const monitorStructure = rowMonitor(slice.html);
  return {
    mode: "console",
    chartHtml: slice.html,
    chartStart: slice.start,
    monitorStructure,
    fingerprintSource: monitorStructure,
  };
}

export function parseConsoleZenLanding(prepared) {
  const tableHtml = String(prepared?.chartHtml ?? "");
  const models = {};
  const offers = new Set();
  for (const row of rowSegments(tableHtml)) {
    const name = slotTitle(row.html, "model-name") ?? slotText(row.html, "model-name");
    if (!name) throw new Error(`Console Zen landing row ${JSON.stringify(row.id)} has no model name`);
    const sale = slotText(row.html, "sale-tag") || null;
    if (sale) offers.add(sale);
    const prices = {};
    const cells = [...row.html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)];
    for (const cell of cells) {
      const type = attr(cell[0], "data-price-type");
      if (!type) continue;
      const parsed = priceCell(cell[1]);
      if (parsed.current.kind === "invalid" || parsed.list?.kind === "invalid") {
        throw new Error(`Console Zen landing row ${JSON.stringify(name)} has an invalid ${type} price`);
      }
      prices[type] = {
        current: parsed.current.kind === "unlimited" ? null : parsed.current.value,
        list: parsed.list?.kind === "unlimited" ? null : parsed.list?.value ?? null,
      };
      if (prices[type].current != null && prices[type].list != null && prices[type].current < prices[type].list && !sale) {
        offers.add(`discount:${row.id}:${type}`);
      }
    }
    models[row.id] = { id: row.id, name, sale, prices };
  }
  if (!Object.keys(models).length) throw new Error("Console Zen landing parser found no models");
  return { models, offers: [...offers].sort(), monitorStructure: prepared.monitorStructure };
}

export function buildConsoleCatalog(parsed, { kind = "go" } = {}) {
  const catalogKind = kind === "zen" ? "zen" : "go";
  const decoded = decodeConsoleCatalog(parsed, { kind: catalogKind });
  const rawById = new Map(parsed.data.map((item) => [String(item.id).trim(), item]));
  return decoded.map((model) => {
    const raw = rawById.get(model.id) ?? {};
    return {
      ...model,
      canonicalId: typeof raw.canonical_id === "string" ? raw.canonical_id : null,
      family: typeof raw.family === "string" ? raw.family : null,
      openWeights: typeof raw.open_weights === "boolean" ? raw.open_weights : null,
      releaseDate: typeof raw.release_date === "string" ? raw.release_date : null,
      lastUpdated: typeof raw.last_updated === "string" ? raw.last_updated : null,
      limits: raw.limit && typeof raw.limit === "object" ? raw.limit : null,
      recommendedApi: typeof raw.recommended_api === "string" ? raw.recommended_api : null,
      apiBaseUrls: raw.api && typeof raw.api === "object"
        ? [...new Set(Object.values(raw.api).map((entry) => entry && entry.base_url).filter((value) => typeof value === "string"))].sort()
        : [],
    };
  });
}

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function canonicalPricingName(value) {
  return normalizeSpace(value).replace(/\s*\([^)]*\)\s*$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function cacheWriteRate(value) {
  const scalar = finite(value);
  if (scalar != null) return scalar;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const values = Object.values(value).map(finite).filter((number) => number != null);
  return values.length ? Math.max(...values) : null;
}

function thresholdLabel(threshold) {
  const tokens = threshold.tokens >= 1_000_000 ? `${threshold.tokens / 1_000_000}M` : `${threshold.tokens / 1_000}K`;
  const operator = ({ gt: ">", gte: ">=", lt: "<", lte: "<=" })[threshold.operator] ?? threshold.operator;
  return `context ${operator} ${tokens} tokens`;
}

function contextThreshold(when) {
  const context = when && typeof when === "object" ? when.context : null;
  if (!context || typeof context !== "object") return null;
  const entries = Object.entries(context);
  if (entries.length !== 1) return null;
  const [operator, raw] = entries[0];
  if (!["gt", "gte", "lt", "lte"].includes(operator) || typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return { operator, tokens: raw };
}

function pricingRow(input, output, usageUsd) {
  const inputPerM = finite(input?.price);
  const outputPerM = finite(output?.price);
  if (inputPerM == null || outputPerM == null) return null;
  return {
    inputPerM,
    outputPerM,
    cachedReadPerM: finite(input?.cache?.read),
    cachedWritePerM: cacheWriteRate(input?.cache?.write),
    usageUsd: finite(usageUsd),
  };
}

export function translateCostRows(model, usageUsd = null) {
  const text = model?.cost?.text;
  if (!text) return [];
  const base = pricingRow(text.input, text.output, usageUsd);
  if (!base) return [];
  const rows = [[model.name ?? model.id, base]];
  const overrides = new Map();
  for (const term of [["input", text.input], ["output", text.output]]) {
    const list = Array.isArray(term[1]?.overrides) ? term[1].overrides : [];
    for (const entry of list) {
      const threshold = contextThreshold(entry?.when);
      if (!threshold) continue;
      const key = `${threshold.operator}:${threshold.tokens}`;
      if (!overrides.has(key)) overrides.set(key, { threshold, input: {}, output: {} });
      const target = overrides.get(key);
      if (term[0] === "input") {
        target.input.price = finite(entry.price);
        if (entry.cache) target.input.cache = entry.cache;
      } else {
        target.output.price = finite(entry.price);
      }
    }
  }
  for (const { threshold, input, output } of overrides.values()) {
    const mergedInput = { ...text.input, ...input, cache: { ...(text.input?.cache ?? {}), ...(input.cache ?? {}) } };
    const mergedOutput = { ...text.output, ...output };
    const row = pricingRow(mergedInput, mergedOutput, usageUsd);
    if (row) rows.push([`${model.name ?? model.id} (${thresholdLabel(threshold)})`, row]);
  }
  return rows;
}

function estimateRow(planCell, planPolicy, modelType, canonicalId) {
  if (!planCell) {
    return {
      requests5h: null,
      requestsWeek: null,
      requestsMonth: null,
      promotionMultiplier: null,
      promotionTiming: null,
      limitState: "unknown",
      limitEvidence: "api_only_no_estimate",
      unlimited: false,
      estimate: false,
      modelType,
      canonicalId,
    };
  }
  if (planCell.limitState === "unlimited") {
    return {
      requests5h: null,
      requestsWeek: null,
      requestsMonth: null,
      promotionMultiplier: null,
      promotionTiming: null,
      limitState: "unlimited",
      limitEvidence: "landing_explicit_unlimited",
      unlimited: true,
      estimate: false,
      modelType,
      canonicalId,
    };
  }
  const five = finite(planCell.requests5h);
  if (five == null) {
    return {
      requests5h: null,
      requestsWeek: null,
      requestsMonth: null,
      promotionMultiplier: null,
      promotionTiming: null,
      limitState: "unknown",
      limitEvidence: "landing_estimate_missing",
      unlimited: false,
      estimate: false,
      modelType,
      canonicalId,
    };
  }
  const fivePercent = finite(planPolicy?.fiveHourPercent) ?? 20;
  const weekPercent = finite(planPolicy?.weeklyPercent) ?? 50;
  const monthPercent = finite(planPolicy?.monthlyPercent) ?? 100;
  return {
    requests5h: five,
    requestsWeek: Math.max(1, Math.round(five * weekPercent / fivePercent)),
    requestsMonth: Math.max(1, Math.round(five * monthPercent / fivePercent)),
    promotionMultiplier: null,
    promotionTiming: null,
    limitState: "finite",
    limitEvidence: "landing_estimate",
    unlimited: false,
    estimate: true,
    estimateBasis: `landing 5h estimate × docs ${weekPercent}%/${fivePercent}% weekly and ${monthPercent}%/${fivePercent}% monthly`,
    modelType,
    canonicalId,
  };
}

function modelPlanCell(go, modelId, name, plan) {
  const byId = go?.plans?.[plan]?.[modelId];
  if (byId) return byId;
  const byName = go?.models && Object.values(go.models).find((entry) => entry.name === name);
  return byName?.plans?.[plan] ?? null;
}

export function enrichGoSnapshot(go, docs, api) {
  const catalog = Array.isArray(api?.catalog) ? api.catalog : Object.values(api?.catalog ?? {});
  if (!catalog.length) return { go, docs };
  const policy = docs?.planPolicy ?? null;
  const requests = { ...(docs?.requests ?? {}) };
  const requestsPlus = { ...(docs?.requestsPlus ?? {}) };
  const pricing = { ...(docs?.pricing ?? {}) };
  const pricingPlus = { ...(docs?.pricingPlus ?? {}) };
  const modelTypes = { ...(docs?.modelTypes ?? {}) };
  const canonicalIds = { ...(docs?.canonicalIds ?? {}) };
  const privacyById = { ...(docs?.privacyById ?? {}) };

  for (const model of catalog) {
    const name = model.name ?? model.id;
    const nameKey = canonicalPricingName(name);
    for (const label of Object.keys(pricing)) {
      if (canonicalPricingName(label) === nameKey) delete pricing[label];
    }
    for (const label of Object.keys(pricingPlus)) {
      if (canonicalPricingName(label) === nameKey) delete pricingPlus[label];
    }
    const goCell = modelPlanCell(go, model.id, name, "go");
    const plusCell = modelPlanCell(go, model.id, name, "go-plus");
    requests[name] = estimateRow(goCell, policy, model.type ?? "unknown", model.canonicalId ?? null);
    if (plusCell) requestsPlus[name] = estimateRow(plusCell, policy, model.type ?? "unknown", model.canonicalId ?? null);
    for (const [label, row] of translateCostRows(model, model.monthlyUsage?.go ?? null)) pricing[label] = row;
    for (const [label, row] of translateCostRows(model, model.monthlyUsage?.["go-plus"] ?? null)) pricingPlus[label] = row;
    modelTypes[name] = model.type ?? "unknown";
    canonicalIds[name] = model.canonicalId ?? null;
    privacyById[model.id] = {
      canonicalId: model.canonicalId ?? null,
      type: model.type ?? "unknown",
      training: model.training ?? null,
      zdr: model.zdr ?? null,
      limitedRegions: model.limitedRegions ?? null,
      retention: docs?.privacy?.[name] ?? null,
      monthlyUsage: model.monthlyUsage ?? null,
      free: isFree(model),
      quotaExempt: isQuotaExempt(model),
      hasUsablePricing: hasUsablePricing(model),
    };
  }

  return {
    go: {
      ...go,
      plans: go?.plans ?? null,
      models: go?.models ?? null,
    },
    docs: {
      ...docs,
      requests,
      ...(Object.keys(requestsPlus).length ? { requestsPlus } : {}),
      pricing,
      ...(Object.keys(pricingPlus).length ? { pricingPlus } : {}),
      modelTypes,
      canonicalIds,
      privacyById,
    },
  };
}

export function enrichZenApiCatalog(api) {
  if (!api?.catalog) return api;
  const models = { ...(api.models ?? []) };
  return { ...api, models };
}

export function catalogById(catalog) {
  return Object.fromEntries((Array.isArray(catalog) ? catalog : Object.values(catalog ?? {})).map((model) => [model.id, model]));
}

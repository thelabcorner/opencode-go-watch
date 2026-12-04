import { diffSnapshots } from "./diff.js";
import { sha256Text } from "./fingerprint.js";
import {
  buildGoApiChangeMessages,
  diffGoModelsApi,
  isGoApiChange,
  prepareGoModelsApi,
  preserveGoApiEconomics,
} from "./go-api.js";
import {
  parsePreparedDocsPage,
  parsePreparedGoPage,
  limitStateOf,
  prepareDocsPage,
  prepareGoPage,
} from "./parsers.js";
import { enrichGoSnapshot } from "./console-sources.js";
import { validationStampDue } from "./resource-budget.js";
import {
  buildBootMessage,
  buildChangeMessages,
  buildErrorMessage,
  buildRecoveryMessage,
  sendTelegram,
  telegramConfigured,
} from "./telegram.js";

const SNAPSHOT_KEY = "snapshot:v1";
const HOT_KEY = "hot:v1";
const META_KEY = "meta:v1";
const ERROR_KEY = "error:v1";
const SNAPSHOT_SCHEMA = 9;
const ERROR_REPEAT_MS = 6 * 60 * 60 * 1000;
const HEARTBEAT_MS = 60 * 60 * 1000;
const MAX_PAGE_BYTES = 5_000_000;
const MIN_GO_API_MODELS = 10;

function countKeys(value) {
  return value ? Object.keys(value).length : 0;
}

export function validateSnapshot(snapshot) {
  const errors = [];
  const chartCount = countKeys(snapshot.go?.chart);
  const requestCount = countKeys(snapshot.docs?.requests);
  const pricingCount = countKeys(snapshot.docs?.pricing);
  const profileCount = countKeys(snapshot.docs?.profiles);

  const consoleDocs = snapshot.docs?.mode === "console";
  if (chartCount < 5) errors.push(`chart parser found ${chartCount} models; refusing baseline update`);
  if (!consoleDocs) {
    if (requestCount < 10) errors.push(`docs request table found ${requestCount} models; refusing baseline update`);
    if (pricingCount < 10) errors.push(`docs pricing table found ${pricingCount} rows; refusing baseline update`);
    if (profileCount < 8) errors.push(`docs request profiles found ${profileCount} models; refusing baseline update`);
    if (snapshot.docs?.requestsPlus) {
      const plusCount = countKeys(snapshot.docs.requestsPlus);
      if (plusCount < 10) errors.push(`Go Plus docs request table found ${plusCount} models; refusing baseline update`);
    }
    if (snapshot.docs?.pricingPlus) {
      const plusCount = countKeys(snapshot.docs.pricingPlus);
      if (plusCount < 10) errors.push(`Go Plus docs pricing table found ${plusCount} rows; refusing baseline update`);
    }
    if (Boolean(snapshot.docs?.requestsPlus) !== Boolean(snapshot.docs?.pricingPlus)) errors.push("Go Plus docs request and pricing tables are incomplete");
  } else {
    if (!snapshot.docs?.plans || !Object.keys(snapshot.docs.plans).length) errors.push("Console docs plan table is empty");
    if (!snapshot.docs?.planPolicy || countKeys(snapshot.docs.planPolicy) < 3) errors.push("Console docs usage-window policy is incomplete");
  }
  if (countKeys(snapshot.docs?.limits) !== 3) errors.push("docs usage-window policy is incomplete");

  if (snapshot.sources?.api) {
    const apiCount = snapshot.api?.modelIds?.length ?? 0;
    if (apiCount < MIN_GO_API_MODELS) errors.push(`Go models API found ${apiCount} models; refusing baseline update`);
    if (!snapshot.api?.models || snapshot.api.models.length !== apiCount) errors.push("Go models API semantic model list is incomplete");
    if (new Set(snapshot.api?.modelIds ?? []).size !== apiCount) errors.push("Go models API contains duplicate model IDs");
    if (snapshot.api?.catalog) {
      if (!Array.isArray(snapshot.api.catalog) || snapshot.api.catalog.length !== apiCount) errors.push("Go models API structured catalog is incomplete");
      if (new Set(snapshot.api.catalog.map((model) => model.id)).size !== apiCount) errors.push("Go models API structured catalog contains duplicate model IDs");
      if (!snapshot.api.catalogById || Object.keys(snapshot.api.catalogById).length !== apiCount) errors.push("Go models API catalog index is incomplete");
    }
  }

  for (const [name, row] of [...Object.entries(snapshot.docs?.requests ?? {}), ...Object.entries(snapshot.docs?.requestsPlus ?? {})]) {
    const state = limitStateOf(row);
    if (row.unlimited !== (state === "unlimited")) errors.push(`${name}.unlimited is inconsistent with limitState=${state}`);
    if (state === "unlimited" || state === "unknown") {
      for (const field of ["requests5h", "requestsWeek", "requestsMonth"]) {
        if (row[field] != null) errors.push(`${name}.${field} must be null when docs limitState=${state}`);
      }
      const unlimitedEvidence = consoleDocs
        ? ["docs_explicit_unlimited", "landing_explicit_unlimited"]
        : ["docs_explicit_unlimited"];
      const unknownEvidence = consoleDocs
        ? ["docs_empty_row", "api_only_no_estimate", "landing_estimate_missing"]
        : ["docs_empty_row"];
      if (state === "unlimited" && !unlimitedEvidence.includes(row.limitEvidence)) errors.push(`${name}.limitEvidence does not explicitly support docs unlimited state`);
      if (state === "unknown" && !unknownEvidence.includes(row.limitEvidence)) errors.push(`${name}.limitEvidence does not explain docs unknown state`);
      continue;
    }
    if (state !== "finite") errors.push(`${name}.limitState is invalid`);
    const finiteEvidence = consoleDocs ? ["docs_numeric", "landing_estimate"] : ["docs_numeric"];
    if (!finiteEvidence.includes(row.limitEvidence)) errors.push(`${name}.limitEvidence does not support finite docs state`);
    for (const field of ["requests5h", "requestsWeek", "requestsMonth"]) {
      if (!Number.isSafeInteger(row[field]) || row[field] <= 0) errors.push(`${name}.${field} is invalid`);
    }
    if (row.requestsWeek < row.requests5h) errors.push(`${name}: weekly estimate is below 5-hour estimate`);
    if (row.requestsMonth < row.requestsWeek) errors.push(`${name}: monthly estimate is below weekly estimate`);
  }

  for (const [name, row] of Object.entries(snapshot.go?.chart ?? {})) {
    const state = limitStateOf(row);
    if (row.unlimited !== (state === "unlimited")) errors.push(`${name}.unlimited is inconsistent with limitState=${state}`);
    if (state === "unlimited") {
      if (row.requests5h != null) errors.push(`${name}.requests5h must be null for an infinite Go-chart entry`);
      if (!["chart_data_infinite", "chart_explicit_text", "chart_marker_and_text"].includes(row.limitEvidence)) errors.push(`${name}.limitEvidence does not explicitly support chart unlimited state`);
    } else if (state === "finite") {
      if (row.limitEvidence !== "chart_numeric") errors.push(`${name}.limitEvidence does not support finite chart state`);
      if (!Number.isSafeInteger(row.requests5h) || row.requests5h <= 0) errors.push(`${name}.requests5h is invalid`);
    } else {
      errors.push(`${name}.limitState=${state} is not safe for a parsed chart row`);
    }
    for (const field of ["baseRequests5h", "monthlyAllowanceUsd", "baseMonthlyAllowanceUsd"]) {
      const value = row[field];
      if (value != null && (typeof value !== "number" || !Number.isFinite(value) || value <= 0)) errors.push(`${name}.${field} is invalid`);
    }
    if (row.regionUrl != null && typeof row.regionUrl !== "string") errors.push(`${name}.regionUrl is invalid`);
    if (row.plusLimitState != null) {
      if (!["finite", "unlimited"].includes(row.plusLimitState)) errors.push(`${name}.plusLimitState is invalid`);
      if (row.plusLimitEvidence !== (row.plusLimitState === "unlimited" ? "chart_explicit_text" : "chart_numeric")) errors.push(`${name}.plusLimitEvidence is invalid`);
      if (row.plusLimitState === "finite" && (!Number.isSafeInteger(row.plusRequests5h) || row.plusRequests5h <= 0)) errors.push(`${name}.plusRequests5h is invalid`);
      if (row.plusLimitState === "unlimited" && row.plusRequests5h != null) errors.push(`${name}.plusRequests5h must be null when unlimited`);
      if (row.plusMonthlyAllowanceUsd != null && (!Number.isFinite(row.plusMonthlyAllowanceUsd) || row.plusMonthlyAllowanceUsd <= 0)) errors.push(`${name}.plusMonthlyAllowanceUsd is invalid`);
    }
  }

  if (errors.length) throw new Error(`Snapshot validation failed: ${errors.join("; ")}`);
}

function hotFromSnapshot(snapshot, requireApi = false) {
  if (snapshot?.schema !== SNAPSHOT_SCHEMA || !snapshot.sourceState?.go || !snapshot.sourceState?.docs) return null;
  if (requireApi && !snapshot.sourceState?.api) return null;
  return { schema: SNAPSHOT_SCHEMA, sourceState: snapshot.sourceState };
}

async function readHot(env) {
  return env.STATE.get(HOT_KEY, { type: "json" });
}

async function writeHot(env, hot) {
  await env.STATE.put(HOT_KEY, JSON.stringify(hot));
}

function validatorHeaders(previousSource) {
  if (!previousSource?.fingerprint) return {};
  if (previousSource.etag) return { "if-none-match": previousSource.etag };
  if (previousSource.lastModified) return { "if-modified-since": previousSource.lastModified };
  return {};
}

async function cancelBody(response) {
  try {
    if (response.body) await response.body.cancel();
  } catch {
    // The body is an optimization detail. A cancellation failure does not make the
    // validator unusable and should not turn a healthy watch into an outage.
  }
}

async function fetchPage(url, fetchImpl, previousSource, accept = "text/html,application/xhtml+xml") {
  const response = await fetchImpl(url, {
    headers: {
      accept,
      "user-agent": "opencode-go-watch/1.3 (+https://github.com/thelabcorner/opencode-go-watch)",
      "cache-control": "no-cache",
      pragma: "no-cache",
      ...validatorHeaders(previousSource),
    },
    cf: { cacheTtl: 0, cacheEverything: false },
    signal: AbortSignal.timeout(15_000),
  });

  const responseEtag = response.headers.get("etag");
  const responseLastModified = response.headers.get("last-modified");
  const etag = responseEtag || previousSource?.etag || null;
  const lastModified = etag ? null : responseLastModified || previousSource?.lastModified || null;

  if (response.status === 304) {
    if (!previousSource?.fingerprint) throw new Error(`Fetch ${url} returned 304 without a reusable baseline fingerprint`);
    return { kind: "not-modified", mode: "304", etag, lastModified };
  }
  if (!response.ok) throw new Error(`Fetch ${url} failed with HTTP ${response.status}`);

  // Some CDNs return 200 even when a conditional request names the representation
  // they serve. An identical ETag is authoritative for representation identity, so
  // do not decode/allocate a body just to prove the same thing again.
  if (previousSource?.etag && responseEtag && responseEtag === previousSource.etag) {
    await cancelBody(response);
    return { kind: "not-modified", mode: "etag", etag: responseEtag, lastModified: null };
  }

  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_PAGE_BYTES) {
    await cancelBody(response);
    throw new Error(`Fetch ${url} declared ${declared.toLocaleString()} bytes; refusing oversized page`);
  }

  const body = await response.text();
  if (!body.trim()) throw new Error(`Fetch ${url} returned an empty body`);
  if (body.length > MAX_PAGE_BYTES) throw new Error(`Fetch ${url} returned ${body.length.toLocaleString()} bytes; refusing oversized page`);
  return { kind: "body", body, etag, lastModified };
}

async function inspectSource({ response, previousSource, prepare }) {
  if (response.kind === "not-modified") {
    return {
      prepared: null,
      changed: false,
      mode: response.mode,
      sourceState: {
        fingerprint: previousSource.fingerprint,
        etag: response.etag,
        lastModified: response.lastModified,
      },
    };
  }

  const prepared = prepare(response.body);
  const fingerprint = await sha256Text(prepared.fingerprintSource);
  const sourceState = { fingerprint, etag: response.etag, lastModified: response.lastModified };
  if (previousSource?.fingerprint === fingerprint) {
    return { prepared: null, changed: false, mode: "fingerprint", sourceState };
  }
  return { prepared, changed: true, mode: "parsed", sourceState };
}

function sameSourceState(a, b) {
  if (!a && !b) return true;
  return Boolean(a && b)
    && a.fingerprint === b.fingerprint
    && a.etag === b.etag
    && a.lastModified === b.lastModified;
}

function sameHot(a, b) {
  return Boolean(a && b)
    && a.schema === b.schema
    && sameSourceState(a.sourceState?.go, b.sourceState?.go)
    && sameSourceState(a.sourceState?.docs, b.sourceState?.docs)
    && sameSourceState(a.sourceState?.api, b.sourceState?.api);
}

async function inspectSources(env, fetchImpl, hot, now = new Date()) {
  const goUrl = env.OPENCODE_GO_URL || "https://opencode.ai/console/go";
  const docsUrl = env.OPENCODE_DOCS_URL || "https://opencode.ai/docs/console/go/";
  const apiUrl = String(env.OPENCODE_GO_MODELS_URL ?? "").trim() || null;
  const previousGoSource = hot?.sourceState?.go ?? null;
  const previousDocsSource = hot?.sourceState?.docs ?? null;
  const previousApiSource = apiUrl ? hot?.sourceState?.api ?? null : null;

  const [goResponse, docsResponse, apiResponse] = await Promise.all([
    fetchPage(goUrl, fetchImpl, previousGoSource),
    fetchPage(docsUrl, fetchImpl, previousDocsSource),
    apiUrl ? fetchPage(apiUrl, fetchImpl, previousApiSource, "application/json") : Promise.resolve(null),
  ]);
  const [go, docs, api] = await Promise.all([
    inspectSource({ response: goResponse, previousSource: previousGoSource, prepare: prepareGoPage }),
    inspectSource({ response: docsResponse, previousSource: previousDocsSource, prepare: prepareDocsPage }),
    apiResponse ? inspectSource({ response: apiResponse, previousSource: previousApiSource, prepare: prepareGoModelsApi }) : Promise.resolve(null),
  ]);

  const validatedAt = now.toISOString();
  const sourceState = {
    go: { ...go.sourceState, validatedAt },
    docs: { ...docs.sourceState, validatedAt },
  };
  const optimization = { go: go.mode, docs: docs.mode };
  if (api) {
    sourceState.api = { ...api.sourceState, validatedAt };
    optimization.api = api.mode;
  }

  return {
    goUrl,
    docsUrl,
    apiUrl,
    go,
    docs,
    api,
    hot: { schema: SNAPSHOT_SCHEMA, sourceState },
    optimization,
  };
}

function buildCandidate(previous, inspected, now) {
  const parsedGo = inspected.go.changed
    ? parsePreparedGoPage(inspected.go.prepared)
    : previous?.go;
  const parsedDocs = inspected.docs.changed
    ? parsePreparedDocsPage(inspected.docs.prepared)
    : previous?.docs;
  const parsedApi = inspected.api
    ? inspected.api.changed
      ? inspected.api.prepared?.api
      : previous?.api
    : null;
  if (!parsedGo || !parsedDocs) throw new Error("A semantic baseline is required to reuse an unchanged source");
  if (inspected.api && !parsedApi) throw new Error("A Go models API baseline is required to reuse an unchanged API source");
  const api = inspected.api?.changed ? preserveGoApiEconomics(parsedApi, previous?.api, now) : parsedApi;
  const { go, docs } = enrichGoSnapshot(parsedGo, parsedDocs, api);

  const sources = { go: inspected.goUrl, docs: inspected.docsUrl };
  if (inspected.apiUrl) sources.api = inspected.apiUrl;
  const snapshot = {
    schema: SNAPSHOT_SCHEMA,
    checkedAt: now.toISOString(),
    sources,
    sourceState: inspected.hot.sourceState,
    go,
    docs,
    ...(api ? { api } : {}),
  };
  validateSnapshot(snapshot);
  return snapshot;
}

/**
 * Standalone collection helper used by tests/tools. runWatch uses a still cheaper
 * hot-state path which avoids loading the full semantic snapshot when every source
 * is unchanged.
 */
export async function collectSnapshot(env, fetchImpl = fetch, now = new Date(), previous = null) {
  const requireApi = Boolean(String(env.OPENCODE_GO_MODELS_URL ?? "").trim());
  const hot = hotFromSnapshot(previous, requireApi);
  const inspected = await inspectSources(env, fetchImpl, hot, now);
  const snapshot = buildCandidate(previous, inspected, now);
  return {
    snapshot,
    optimization: inspected.optimization,
    semanticDirty: !previous || inspected.go.changed || inspected.docs.changed || Boolean(inspected.api?.changed) || previous.schema !== SNAPSHOT_SCHEMA,
    sourceStateDirty: !hot || !sameHot(hot, inspected.hot),
  };
}

export async function readSnapshot(env) {
  return env.STATE.get(SNAPSHOT_KEY, { type: "json" });
}

function latestIso(...values) {
  let best = null;
  let bestMs = -Infinity;
  for (const value of values) {
    const ms = Date.parse(value ?? "");
    if (Number.isFinite(ms) && ms > bestMs) {
      best = value;
      bestMs = ms;
    }
  }
  return best;
}

/**
 * Merge the lightweight periodic source-validation timestamps from HOT_KEY into
 * a stored semantic snapshot without writing the full snapshot on unchanged
 * polls. Semantic `checkedAt` remains the last full-snapshot write; catalog
 * freshness uses the API source's latest successful validation.
 */
export function applyEffectiveObservation(snapshot, hot) {
  if (!snapshot) return snapshot;
  const state = hot?.sourceState ?? {};
  const sourceValidatedAt = latestIso(state.go?.validatedAt, state.docs?.validatedAt, state.api?.validatedAt);
  const catalogValidatedAt = state.api?.fingerprint === snapshot.sourceState?.api?.fingerprint
    && state.api?.fingerprint ? state.api.validatedAt ?? null : null;
  const catalogSource = snapshot.api?.catalogSource ?? "unknown";
  const lastGood = catalogSource === "last-good";
  const storedCatalogAt = snapshot.api?.catalogFetchedAt ?? null;
  const effectiveCatalogAt = lastGood ? storedCatalogAt : latestIso(catalogValidatedAt, storedCatalogAt);
  const api = snapshot.api ? {
    ...snapshot.api,
    ...(effectiveCatalogAt ? { catalogFetchedAt: effectiveCatalogAt } : {}),
    catalogValidatedAt: lastGood ? null : catalogValidatedAt,
    catalogLastGoodAt: lastGood ? storedCatalogAt : null,
  } : null;
  return {
    ...snapshot,
    ...(api ? { api } : {}),
    validation: {
      semanticCheckedAt: snapshot.checkedAt ?? null,
      sourceValidatedAt,
      catalogValidatedAt: lastGood ? null : catalogValidatedAt,
      catalogObservedAt: effectiveCatalogAt,
      catalogSource,
      catalogLastGoodAt: lastGood ? storedCatalogAt : null,
    },
  };
}

export async function readEffectiveSnapshot(env) {
  const [snapshot, hot] = await Promise.all([readSnapshot(env), readHot(env)]);
  return applyEffectiveObservation(snapshot, hot);
}

export function validateTransition(previous, snapshot) {
  if (!previous) return;
  /** @type {Array<[string, number, number, number, number]>} */
  const checks = [
    ["chart", countKeys(previous.go?.chart), countKeys(snapshot.go?.chart), 0.60, 4],
  ];
  if (snapshot.docs?.mode !== "console") {
    checks.push(
      ["docs request table", countKeys(previous.docs?.requests), countKeys(snapshot.docs?.requests), 0.40, 5],
      ["docs pricing table", countKeys(previous.docs?.pricing), countKeys(snapshot.docs?.pricing), 0.50, 8],
      ["docs request profiles", countKeys(previous.docs?.profiles), countKeys(snapshot.docs?.profiles), 0.50, 5],
    );
  } else {
    checks.push(["docs pricing table", countKeys(previous.docs?.pricing), countKeys(snapshot.docs?.pricing), 0.50, 8]);
  }
  if (previous.api && snapshot.api) {
    checks.push(["Go API models", previous.api.modelIds?.length ?? 0, snapshot.api.modelIds?.length ?? 0, 0.50, 8]);
  }

  for (const [label, before, after, maxDropFraction, minDrop] of checks) {
    if (!before || after >= before) continue;
    const drop = before - after;
    const fraction = drop / before;
    if (drop >= minDrop && fraction > maxDropFraction) {
      throw new Error(`Suspicious ${label} shrink: ${before} → ${after} (${Math.round(fraction * 100)}% removed); refusing baseline update`);
    }
  }
}

export async function resetBaseline(env) {
  await Promise.all([
    env.STATE.delete(SNAPSHOT_KEY),
    env.STATE.delete(HOT_KEY),
    env.STATE.delete(ERROR_KEY),
  ]);
  await writeMeta(env, {
    baselineResetAt: new Date().toISOString(),
    lastChangeCount: 0,
  });
}

async function readMeta(env) {
  return (await env.STATE.get(META_KEY, { type: "json" })) ?? {};
}

async function writeMeta(env, patch) {
  const current = await readMeta(env);
  await env.STATE.put(META_KEY, JSON.stringify({ ...current, ...patch }));
}

async function maybeHeartbeat(env, checkedAt) {
  const now = new Date(checkedAt);
  // The scheduled event time passed by index.js makes :00 deterministic for the
  // current 10-minute cadence. This keeps steady-state META reads to once per hour.
  if (now.getUTCMinutes() !== 0) return;
  const meta = await readMeta(env);
  const last = new Date(meta.lastHeartbeatAt ?? 0).getTime();
  if (Number.isFinite(last) && now.getTime() - last < HEARTBEAT_MS) return;
  await env.STATE.put(META_KEY, JSON.stringify({ ...meta, lastSuccessAt: checkedAt, lastHeartbeatAt: checkedAt }));
}

async function loadSnapshotIfNeeded(env, existing) {
  return existing ?? readSnapshot(env);
}

export async function runWatch(env, { fetchImpl = fetch, now = new Date(), forceNotify = false } = {}) {
  // HOT_KEY contains only validators/fingerprints. The large semantic snapshot is
  // deliberately absent from the common one-minute path.
  let [hot, previousError] = await Promise.all([
    readHot(env),
    env.STATE.get(ERROR_KEY, { type: "json" }),
  ]);
  let previous = null;
  const requireApi = Boolean(String(env.OPENCODE_GO_MODELS_URL ?? "").trim());

  // One-time migration / recovery path for deployments created before HOT_KEY or
  // before the Go models API became part of the source inventory.
  if (!hot || hot.schema !== SNAPSHOT_SCHEMA || requireApi && !hot.sourceState?.api) {
    previous = await readSnapshot(env);
    hot = hotFromSnapshot(previous, requireApi);
  }

  const inspected = await inspectSources(env, fetchImpl, hot, now);
  const optimization = inspected.optimization;
  const sourceStateDirty = !hot || !sameHot(hot, inspected.hot);
  const semanticDirty = !hot || inspected.go.changed || inspected.docs.changed || Boolean(inspected.api?.changed);
  const checkedAt = now.toISOString();
  const timeZone = env.TIMEZONE || "America/Chicago";

  // Absolute hot path: all configured upstream semantic regions are proven
  // identical. No semantic snapshot read, parser walk, validation, or diff engine.
  if (!semanticDirty && previous?.schema !== 1) {
    // Persist only the tiny validator/fingerprint record with the latest source
    // validation time. The full semantic snapshot stays untouched when nothing
    // semantic changed, so catalog freshness can advance without snapshot churn.
    if (sourceStateDirty || validationStampDue(hot, inspected.hot)) await writeHot(env, inspected.hot);

    if (forceNotify || previousError) previous = await loadSnapshotIfNeeded(env, previous);
    if (forceNotify && previous) {
      const current = { ...previous, checkedAt, sourceState: inspected.hot.sourceState };
      const manual = buildBootMessage(current, timeZone)
        .replace("OPENCODE GO WATCH · ARMED", "OPENCODE GO WATCH · MANUAL CHECK")
        .replace("Baseline captured. Semantic monitoring is live.", "No semantic changes detected. Current sources parse cleanly.");
      await sendTelegram(env, manual, fetchImpl);
    }
    await maybeHeartbeat(env, checkedAt);

    if (previousError && previous) {
      const current = { ...previous, checkedAt, sourceState: inspected.hot.sourceState };
      await sendTelegram(env, buildRecoveryMessage(previousError, current, timeZone), fetchImpl);
      await env.STATE.delete(ERROR_KEY);
      await writeMeta(env, { lastSuccessAt: checkedAt, lastRecoveryAt: checkedAt });
    }

    return { status: "unchanged", changes: [], snapshot: previous, optimization };
  }

  previous = await loadSnapshotIfNeeded(env, previous);
  const snapshot = buildCandidate(applyEffectiveObservation(previous, hot), inspected, now);

  if (!previous) {
    const notifyBootstrap = String(env.NOTIFY_ON_BOOTSTRAP ?? "true").toLowerCase() !== "false";
    if (notifyBootstrap || forceNotify) await sendTelegram(env, buildBootMessage(snapshot, timeZone), fetchImpl);
    // Full baseline first, hot pointer second. If the second write ever fails, the
    // next invocation reconstructs HOT_KEY from the authoritative full baseline.
    await env.STATE.put(SNAPSHOT_KEY, JSON.stringify(snapshot));
    await writeHot(env, inspected.hot);
    await writeMeta(env, {
      lastSuccessAt: checkedAt,
      lastHeartbeatAt: checkedAt,
      lastChangeAt: null,
      lastChangeCount: 0,
      bootstrappedAt: checkedAt,
    });
    if (previousError) await env.STATE.delete(ERROR_KEY);
    return { status: "bootstrapped", changes: [], snapshot, optimization };
  }

  const needsSchemaUpgrade = previous.schema !== SNAPSHOT_SCHEMA;

  // Never diff a newly hardened semantic schema against an older representation.
  // Older snapshots may contain inferences that the new schema intentionally no
  // longer trusts (for example dash-only rows previously promoted to unlimited).
  // Reparse every source, validate the new snapshot, then silently replace the
  // semantic baseline. This prevents a schema deploy from manufacturing alerts out
  // of representation changes or carrying a poisoned inference forward.
  if (needsSchemaUpgrade) {
    await env.STATE.put(SNAPSHOT_KEY, JSON.stringify(snapshot));
    await writeHot(env, inspected.hot);
    await writeMeta(env, {
      lastSuccessAt: checkedAt,
      lastHeartbeatAt: checkedAt,
      lastChangeCount: 0,
      schemaMigratedAt: checkedAt,
      schemaMigratedFrom: previous.schema ?? null,
      schemaMigratedTo: SNAPSHOT_SCHEMA,
    });
    if (previousError) await env.STATE.delete(ERROR_KEY);
    return { status: "migrated", changes: [], snapshot, optimization };
  }

  validateTransition(previous, snapshot);
  const changes = [
    ...diffSnapshots(previous, snapshot),
    ...diffGoModelsApi(previous.api, snapshot.api),
  ];
  const needsApiBaseline = Boolean(snapshot.api && !previous.api);
  const catalogStateChanged = snapshot.api?.catalogSource !== previous.api?.catalogSource;

  if (changes.length) {
    const regularChanges = changes.filter((change) => !isGoApiChange(change));
    const apiChanges = changes.filter(isGoApiChange);
    const messages = [
      ...(regularChanges.length ? buildChangeMessages(regularChanges, snapshot, timeZone) : []),
      ...buildGoApiChangeMessages(apiChanges, snapshot, timeZone),
    ];
    // Advance persistence only after every Telegram card succeeds; failed delivery
    // therefore retries the same semantic diff on the next cron invocation.
    for (const message of messages) await sendTelegram(env, message, fetchImpl);
    await env.STATE.put(SNAPSHOT_KEY, JSON.stringify(snapshot));
    await writeHot(env, inspected.hot);
    await writeMeta(env, {
      lastSuccessAt: checkedAt,
      lastHeartbeatAt: checkedAt,
      lastChangeAt: checkedAt,
      lastChangeCount: changes.length,
    });
  } else {
    // A deployment can alter representation while leaving semantic data identical.
    // Persist the full snapshot only for schema/API-baseline migrations; otherwise
    // the tiny hot state is enough.
    if (needsSchemaUpgrade || needsApiBaseline || catalogStateChanged) await env.STATE.put(SNAPSHOT_KEY, JSON.stringify(snapshot));
    if (sourceStateDirty || catalogStateChanged || validationStampDue(hot, inspected.hot)) await writeHot(env, inspected.hot);
    if (forceNotify) {
      const manual = buildBootMessage(snapshot, timeZone)
        .replace("OPENCODE GO WATCH · ARMED", "OPENCODE GO WATCH · MANUAL CHECK")
        .replace("Baseline captured. Semantic monitoring is live.", "No semantic changes detected. Current sources parse cleanly.");
      await sendTelegram(env, manual, fetchImpl);
    }
    await maybeHeartbeat(env, checkedAt);
  }

  if (previousError) {
    await sendTelegram(env, buildRecoveryMessage(previousError, snapshot, timeZone), fetchImpl);
    await env.STATE.delete(ERROR_KEY);
    await writeMeta(env, { lastSuccessAt: checkedAt, lastRecoveryAt: checkedAt });
  }

  return { status: changes.length ? "changed" : "unchanged", changes, snapshot, optimization };
}

function fingerprintError(error) {
  return String(error?.message ?? error).slice(0, 500);
}

export async function recordFailure(env, error, { fetchImpl = fetch, now = new Date() } = {}) {
  const checkedAt = now.toISOString();
  const message = fingerprintError(error);
  const prior = await env.STATE.get(ERROR_KEY, { type: "json" });
  const sameError = prior?.message === message;
  const lastNotified = new Date(prior?.lastNotifiedAt ?? 0).getTime();
  const shouldNotify = !sameError || !Number.isFinite(lastNotified) || now.getTime() - lastNotified >= ERROR_REPEAT_MS;

  let record = {
    message,
    firstSeenAt: sameError ? prior.firstSeenAt : checkedAt,
    lastSeenAt: checkedAt,
    lastNotifiedAt: sameError ? prior?.lastNotifiedAt ?? null : null,
  };
  await env.STATE.put(ERROR_KEY, JSON.stringify(record));
  await writeMeta(env, { lastFailureAt: checkedAt, lastFailure: message });

  let notificationError = null;
  let notified = false;
  if (shouldNotify) {
    try {
      const sent = await sendTelegram(env, buildErrorMessage(error, checkedAt, env.TIMEZONE || "America/Chicago"), fetchImpl);
      notified = !sent.skipped;
      if (notified) {
        record = { ...record, lastNotifiedAt: checkedAt };
        await env.STATE.put(ERROR_KEY, JSON.stringify(record));
      }
    } catch (sendError) {
      notificationError = String(sendError?.message ?? sendError);
    }
  }

  return { status: "error", notified, error: message, ...(notificationError ? { notificationError } : {}) };
}

export async function getStatus(env) {
  const [meta, snapshot, error, hot] = await Promise.all([
    env.STATE.get(META_KEY, { type: "json" }),
    env.STATE.get(SNAPSHOT_KEY, { type: "json" }),
    env.STATE.get(ERROR_KEY, { type: "json" }),
    readHot(env),
  ]);
  return {
    ok: !error,
    configured: await telegramConfigured(env),
    meta: meta ?? null,
    error: error ?? null,
    snapshot: applyEffectiveObservation(snapshot, hot),
  };
}

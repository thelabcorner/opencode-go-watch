# OpenCode Go + Zen Watch

A zero-server Cloudflare Worker that semantically monitors **OpenCode Go** usage economics and model availability plus the **OpenCode Zen** model catalog, then sends rich Telegram alerts only when something meaningful changes.

The project is deliberately not a whole-page hash watcher. It understands models, request limits, pricing variants, promotions, free-model availability, endpoint routing, deprecations, documentation notes, and cross-source consistency. If a monitored source changes in a way the semantic model does not understand yet, a residual fallback still surfaces the unexplained change instead of silently discarding it.

## Dashboards

- `/` — OpenCode Go dashboard: allowances, all monitored Go models, model-maker logos, chart/docs values, pricing tiers, DeepSeek peak economics, and bounded alert history.
- `/zen` — OpenCode Zen dashboard: all currently available Zen models, **free models highlighted first**, complete published pricing variants, API-only/docs-lag models, current offers/discount wording, deprecations, and Zen alert history.

Both dashboards are server-rendered, dependency-free, responsive across desktop/tablet/mobile, and expose no Worker secrets.

Public machine-readable endpoints: `/catalog`, `/zen/catalog`,
`/usage-yield?plan=go` (also `go-plus` and `go-teams`), and
`/zen/usage-yield`. Reference request counts use a fixed historical
16-workload benchmark, not current provider-published request profiles or
account-specific remaining quota. Structured catalog observations expose their
freshness; the last verified economics remain stale during degraded responses.

For local cross-repository verification against OpenFork, run
`bun scripts/check-openfork-parity.mjs --live` from this checkout.
The script compares captured fixtures and the live public catalog (no keys or
inference calls). Use `--openfork` with an alternate checkout path if needed.

---

## OpenCode Go monitoring

Go is monitored from three complementary surfaces rather than treating any single page as the complete source of truth:

### Sources

1. `https://opencode.ai/inference/go/v1/models` — **authoritative API-first economics and availability catalog** (legacy alias: `https://opencode.ai/zen/go/v1/models`). It carries canonical IDs, model type, context/output limits, per-plan `go.monthly_usage` (`go`, `go-plus`, `go-teams`, or `null`), training/ZDR/limited-region flags, list prices with cache/context overrides, and UTC/service-tier/date multipliers.
2. `https://opencode.ai/console/go` — Go Console landing chart: curated per-plan 5-hour request estimates, per-plan monthly allowances, explicit `∞` state, and limited-time/region notes (legacy `https://opencode.ai/go` serves the same document).
3. `https://opencode.ai/docs/console/go/` — Go Console docs: plan cards, 5-hour/weekly/monthly allowance policy, privacy retention table, decision/embedding list prices, endpoint/Model ID notes, and policy wording.

The current Console comparison uses one `data-layer="model-table"` with `data-model` rows and semantic `data-allowance-type` / `data-plan` cells. Plan keys are read from markup rather than inferred by column position. Historical `go-plan-chart`, `go-usage`, `limit-graph`, and `data-item` representations remain supported for baseline compatibility.

The API catalog and docs are intentionally **not required to contain identical model sets**. OpenCode can expose a model through the API before the human-facing docs or economic tables are updated. The watcher therefore treats an API-only model as a real availability state, not as a parser failure or automatic docs mismatch. Decision, embedding, image, realtime, transcription, and video models remain distinct from chat models.

The API catalog is canonicalized before fingerprinting: volatile `created` timestamps and row ordering are ignored, while stable identity, type, limits, pricing regimes, privacy flags, and unfamiliar residual fields remain monitored. A temporary bare OpenAI-shaped response does not silently erase structured economics; the last verified catalog is preserved as `last-good` and remains **stale** until the structured payload recovers.

### Semantic changes

| Category | Detected change | Telegram treatment |
| --- | --- | --- |
| Model lifecycle | request-table model added / removed | rich `NEW MODEL` / `MODEL REMOVED` card |
| **API availability** | model added / removed from `/inference/go/v1/models` | dedicated Go API model availability card |
| **API metadata** | stable advertised API metadata changes | dedicated Go API metadata card |
| Request limits | Go or Go Plus 5-hour / weekly / monthly estimate changed | grouped per-model, tier-labeled percentage deltas |
| Usage-window policy | 5-hour / weekly / monthly allowance relationship changed | grouped policy card |
| Request profile | input/cached/output request assumptions changed | request-profile card |
| Pricing | Go or Go Plus pricing row/field added, removed, or changed | exact plan and row + dollar/percentage delta |
| Go chart | chart model added / removed; Go/Go Plus requests and monthly usage, promotion baseline, chart ID, or region-policy target changed | chart card |
| Promotion | multiplier / bonus / banner changed | usage-update card |
| Cross-check | chart and docs disagree unexpectedly | mismatch warning / resolved notice |
| Usage notes | DeepSeek peak hours, disclaimers, relevant wording | before/after note card |
| Unknown semantic | monitored landing/docs source changed but known fields did not | residual `UNCLASSIFIED MONITORED CHANGE` |
| **Unknown API semantic** | stable unmodeled Go API metadata changes | residual Go API unclassified card |
| Operational | fetch / parse / validation failure | error alert; known-good baseline preserved |
| Recovery | source becomes healthy again | recovery alert |

Related lifecycle changes are coalesced. A new model that simultaneously adds a request row, price row, request profile, and chart entry becomes one Telegram model card rather than four notifications.

The Go API source also has its own catastrophic-shrink protection. A suspicious mass disappearance from the catalog is rejected rather than being accepted as dozens of model removals, and the known-good baseline is preserved.

When the API source is introduced to an existing installation, its current catalog is silently seeded into the Go baseline. Existing models are not announced as newly added simply because the watcher gained a new source.

---

## OpenCode Zen monitoring

Zen is monitored from three surfaces that carry machine-useful state:

1. `https://opencode.ai/inference/v1/models` — **authoritative availability and structured-economics** list (legacy alias: `https://opencode.ai/zen/v1/models`), including type, canonical ID, limits, raw cost nodes, cache-write TTL regimes, and service-tier/date multipliers.
2. `https://opencode.ai/docs/zen/` — human-readable model catalog, model IDs, endpoints, AI SDK routing, pricing, free-model notes, policy text, and deprecations.
3. `https://opencode.ai/console/zen` — Console pricing landing table: current displayed price, struck list price, explicit sale labels, and cache-read/write columns. This is the promotion-presentation surface, not availability authority.

`https://opencode.ai/zen/` is **not monitored**. It is a marketing/product surface and does not provide the structured catalog/economic information this watcher cares about.

### Reverse-engineered Zen structure

The Zen docs currently expose:

- `## Endpoints`
  - Model
  - Model ID
  - Endpoint
  - AI SDK Package
- `### Models`
  - points to the public `/zen/v1/models` catalog
- `## Pricing`
  - Model
  - Input / 1M
  - Output / 1M
  - Cached Read / 1M
  - Cached Write / 1M
- free-model descriptions
- DeepSeek peak/off-peak information and other policy/economic notes
- deprecated-model rows with deprecation dates

The watcher cross-references those docs against the API instead of assuming the two sources update atomically. A model can therefore appear as **API-only / docs catching up** without being misreported as parser failure.

### Zen semantic changes

| Category | Detected change | Telegram treatment |
| --- | --- | --- |
| **Free availability** | new free model appears | `🆓 OPENCODE ZEN · NEW FREE MODEL` |
| **Free availability** | free model disappears | `🚫 OPENCODE ZEN · FREE MODEL REMOVED` |
| **Free transition** | existing model becomes free | `🆓 OPENCODE ZEN · MODEL IS NOW FREE` |
| **Free transition** | free access becomes paid | `💳 OPENCODE ZEN · FREE ACCESS ENDED` |
| Model availability | model added / removed from `/v1/models` | model lifecycle card |
| Model metadata | API `owned_by` changes | owner-change card |
| Pricing | input/output/cache price changes | exact pricing-row delta |
| **Price decrease** | any numeric price falls | `🏷️ OPENCODE ZEN · PRICE DROP` |
| Pricing rows | variant added / removed | pricing-row card |
| Discount / promotion text | new tracked offer wording appears/disappears | `NEW OFFER / DISCOUNT` card |
| Endpoint routing | endpoint, name, or SDK route changes | endpoint card |
| Deprecation | row added / removed / date changed | deprecation card |
| Free-model notes | free offer wording changes | free-note card |
| Docs/API coverage | API-only or docs-only set changes | consistency card |
| Unknown docs change | residual monitored docs structure/text changes | unclassified Zen card |
| Unknown API change | new unmodeled API metadata changes | unclassified Zen card |
| Operational | Zen fetch/parser/validation failure | Zen error alert; Zen baseline preserved |
| Recovery | both Zen sources healthy again | Zen recovery alert |

### What counts as “free”

The Zen watcher deliberately combines several signals:

- model ID ending in `-free`
- a docs pricing row whose input/output/cached-read values are all `Free`
- a model listed in the docs free-model section

This handles models such as `Big Pickle`, which can be free without using a `-free` suffix, while still recognizing API-first free additions whose documentation has not caught up yet.

### Pricing variants are never collapsed

Rows such as:

- `Off-Peak` / `Peak`
- `≤ 200K tokens` / `> 200K tokens`
- any future parenthesized pricing variant

remain separate semantic rows. A change to one tier does not contaminate another tier, and the Zen dashboard displays every published variant.

### Example Zen alerts

New free model:

```text
🆓 OPENCODE ZEN · NEW FREE MODEL
━━━━━━━━━━━━━━━━━━━━
3 semantic field changes · 2 update cards

🆓 FREE MODEL ADDED
Laguna S 2.1 Free
opencode/laguna-s-2.1-free
Free access is now available

🕒 Aug 20, 2026, 11:30 PM CDT
🔎 Zen models API + Zen docs
```

Price drop:

```text
🏷️ OPENCODE ZEN · PRICE DROP
━━━━━━━━━━━━━━━━━━━━
2 semantic field changes · 1 update card

🏷️ ZEN PRICE DROP
DeepSeek V4 Flash (Off-Peak)
Input: $0.22 → $0.18  ▼ -18.2%
Output: $0.66 → $0.54 ▼ -18.2%
```

Unknown future concept:

```text
🟡 OPENCODE ZEN · UNCLASSIFIED CHANGE
━━━━━━━━━━━━━━━━━━━━

🟡 UNCLASSIFIED ZEN CHANGE
Zen models API
The monitored source changed, but known Zen semantic fields stayed the same.

Before  …
After   …new metadata…
```

---
---

## Usage Yield V2 and public API

`GET /usage-yield?plan=go|go-plus|go-teams` returns the API-first Go ranking. The default plan is `go`; an invalid plan returns `400` with the accepted plan list, and a legacy snapshot without a structured catalog returns `409` for non-default plan requests. `GET /zen/usage-yield` returns the Zen ranking. Both responses are public, cacheable for 60 seconds, and include provenance.

Ranking uses **16 pinned historical benchmark shapes** for reproducible cross-product comparisons. They are deliberately **not claimed to be currently published Go request profiles or live provider telemetry**. The dashboard and JSON label this basis as `pinned-historical-benchmark-prior` / `standardized-workload-prior`.

Each paid entry carries two pricing bases:

- **expected weekly** — the published weekly schedule is evaluated across UTC/service-tier/date regimes and medianed across the pinned workload shapes;
- **instant** — the exact catalog observation time is used, preserving peak/off-peak, cache-write TTL, service-tier, and date effects.

The primary rank uses expected weekly cost. Instant values are shown separately and are not substituted into the monthly-capacity rank.

### Provenance and staleness

`GET /catalog` and `GET /zen/catalog` return structured JSON only; monitored HTML, residual markup, tokens, and secrets are never included. Provenance separates:

- `semanticCheckedAt` — when the full semantic snapshot was last written because a monitored source changed;
- `catalogFetchedAt` / `catalogObservedAt` — the effective latest successful structured-catalog validation;
- `sourceValidatedAt` — the latest successful validation across the configured sources;
- `catalogSource` — `api`, `last-good`, `unknown`, or unavailable;
- `catalogFreshness`, `snapshotStale`, `stale`, and `staleReason`.

Unchanged fingerprint/`304` polls update only the tiny HOT validator record, not the full semantic snapshot. This lets catalog freshness advance truthfully without rewriting the snapshot every poll. A `last-good` catalog is always stale, even when `semanticCheckedAt` or another source is recent. A recent `semanticCheckedAt` caused only by HTML/docs changes is never used as evidence that the API catalog was freshly observed.

Go catalog rows distinguish `monthlyUsageState` / `allowanceState` as `present`, `null`, `missing`, or `unsupported`, so a published `null` allowance is not confused with absent data. Zen catalog rows include canonical identity, type, ownership, limits, endpoint routing, structured pricing, and the raw `cost` node.

---


## Failure-safe architecture

Go and Zen have **independent baselines and error states**. A Zen outage cannot prevent Go from checking, and a Go parser failure cannot stop Zen monitoring.

```text
Cloudflare Cron · every 10 minutes
        |
        +--------------------------+
        |                          |
        v                          v
   Go monitor                 Zen monitor
 API + chart + docs        Zen API + Zen docs
        |                          |
        v                          v
 conditional GETs / ETag / Last-Modified
        |
        v
 canonical semantic fingerprint / SHA-256 fallback
        |
        +---- identical ----> no semantic parse / no Telegram / no baseline write
        |
        v
 semantic parser + transition validation
        |
        +---- suspicious parser/catalog shrink or failure
        |          |
        |          +---- preserve previous baseline + operational alert
        |
        v
 semantic diff
        |
        +---- known change ------> coalesced rich Telegram alert
        |
        +---- no known change
                   |
                   v
             residual fallback
              /           \
        meaningful       normalized noise
           |                  |
   unclassified alert       silent
```

The baseline advances only after required Telegram delivery succeeds. If notification delivery fails, the old baseline remains so the real change retries on the next run instead of being lost.

### Independent Zen KV state

- `zen:snapshot:v1`
- `zen:hot:v1`
- `zen:meta:v1`
- `zen:error:v1`

Go retains its existing independent state, with the Go API catalog stored inside the same Go semantic snapshot and hot-source inventory as the landing and docs sources.

---

## Hot-path optimization

Both monitors are designed around Cloudflare Free-tier efficiency:

1. tiny hot records hold validators + fingerprints
2. conditional GETs use ETag / Last-Modified where representation validators are stable
3. `304` skips body decoding, parsing, snapshot reads, and semantic diffing
4. same-ETag `200` bodies are cancelled
5. if validators are absent or unsuitable, native `crypto.subtle` SHA-256 gates semantic parsing
6. the Go models API is canonicalized before fingerprinting so its volatile `created` timestamp cannot dirty state
7. only changed sources are reparsed; unchanged sources reuse the baseline
8. unchanged checks do not rewrite the semantic snapshot; they update only a tiny HOT record containing per-source validation timestamps
9. heartbeat metadata persists only about hourly, separately from per-poll source validation freshness
10. Go and Zen scheduled work runs concurrently and fails independently
11. expensive residual normalization only runs after a monitored source actually changes
12. the tiny HOT validation record is refreshed each poll so catalog freshness is truthful; at the 10-minute cadence this stays well inside the Workers Free KV write budget, and the full semantic snapshot is still not rewritten

Source GETs get up to two safe retries on transient network/timeout/5xx failures. Telegram POSTs are deliberately **not** automatically retried because an ambiguous POST retry could duplicate an alert.

---

## Bounded alert history

The dashboards use one shared rolling alert archive in KV:

- actionable alerts only — unchanged checks add nothing
- newest first
- maximum 96 retained events
- maximum 96 KiB of stored UTF-8 JSON
- one bounded KV value rather than one key per alert
- legacy Brotli-compressed history remains readable during migration
- history failure is observability-only and never blocks monitoring/baseline advancement

The Go dashboard shows recent Go activity; `/zen` filters the same archive to Zen events.

---

## Telegram anti-spam behavior

- unchanged checks send **nothing**
- related model lifecycle changes are coalesced
- fields for one pricing/request/profile/chart/API object are grouped
- one polling run emits as few messages as possible
- Telegram payloads split only near the 3,850-character safety threshold
- identical operational failures are deduplicated with long reminder spacing
- Go and Zen use separate operational error states
- enabling Go API monitoring on an existing baseline does not announce the existing catalog as newly added

Separate real changes published in different polling snapshots can still generate separate notifications.

---

## Endpoints

### Public dashboards / health

- `GET /` — Go dashboard
- `GET /zen` — Zen dashboard
- `GET /health` — compact Go health state
- `GET /zen/health` — compact Zen health + current model/free counts
- `GET /catalog` — public Go structured catalog + provenance/staleness
- `GET /zen/catalog` — public Zen structured catalog + provenance/staleness
- `GET /usage-yield?plan=go|go-plus|go-teams` — public Go Usage Yield V2 JSON
- `GET /zen/usage-yield` — public Zen Usage Yield V2 JSON
- `GET /dashboard.js` — Go dashboard client behavior
- `GET /zen-dashboard.js` — Zen dashboard client behavior

### Admin Go

- `GET /status`
- `GET /snapshot`
- `POST /check`
- `POST /check/notify`
- `POST /baseline/reset`

### Admin Zen

- `GET /zen/status`
- `GET /zen/snapshot`
- `POST /zen/check`
- `POST /zen/baseline/reset`

### Telegram

- `POST /telegram/setup`
- `POST /telegram/test`

Admin endpoints require `Authorization: Bearer <ADMIN_TOKEN>` or the supported admin-token header.

---

## Security

Never commit the Telegram bot token or admin token. Production values should be Worker secrets:

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put ADMIN_TOKEN
```

`TELEGRAM_CHAT_ID` is optional. If omitted, send the bot `/start` and call `/telegram/setup`; the Worker discovers the latest private chat and stores only its chat ID in KV.

`keep_vars = true` is enabled so dashboard-configured runtime variables survive Git-connected redeployments.

---

## Configuration

The committed non-secret source configuration is:

```toml
OPENCODE_GO_URL = "https://opencode.ai/console/go"
OPENCODE_DOCS_URL = "https://opencode.ai/docs/console/go/"
OPENCODE_GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models"
OPENCODE_ZEN_URL = "https://opencode.ai/console/zen"
OPENCODE_ZEN_DOCS_URL = "https://opencode.ai/docs/zen/"
OPENCODE_ZEN_MODELS_URL = "https://opencode.ai/inference/v1/models"
TIMEZONE = "America/Chicago"
NOTIFY_ON_BOOTSTRAP = "true"
NOTIFY_ON_ZEN_BOOTSTRAP = "true"
```

`OPENCODE_GO_MODELS_URL` enables the API-first structured economics watcher, including all three plan tiers and canonical identity. `OPENCODE_ZEN_URL` enables the Zen Console pricing landing surface. On migration from an older baseline, the current catalog is seeded silently; subsequent stable additions, removals, type/privacy/allowance/price changes, and last-good degradation become semantic alerts.

`NOTIFY_ON_ZEN_BOOTSTRAP=true` means the first successful Zen baseline sends one compact `ZEN WATCH · ARMED` message containing current API/documented/free counts. It does **not** announce every existing model as newly added.

---

## Deploy

```bash
npm install
npm run validate
npm run test:coverage
npx wrangler deploy
```

Wrangler automatically provisions/binds the `STATE` KV namespace when required. The same `*/10 * * * *` cron drives Go and Zen; no second scheduled Worker is needed.

To trigger Go's three-source check immediately after deployment:

```bash
curl -X POST \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  https://YOUR-WORKER.workers.dev/check
```

To trigger Zen baseline creation immediately after deployment:

```bash
curl -X POST \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  https://YOUR-WORKER.workers.dev/zen/check
```

Then open:

```text
https://YOUR-WORKER.workers.dev/
https://YOUR-WORKER.workers.dev/zen
```

---

## Tests

```bash
npm run validate
npm run test:coverage
npm run cf:dry-run
node scripts/live-usage-yield-smoke.mjs

# Optional cross-repository economic parity gate (OpenFork TypeScript runtime):
bun scripts/check-openfork-parity.mjs --live --openfork ../../opencode
npm run bench
```

Set `WATCHER_URL` to also smoke the deployed public `/usage-yield?plan=...`, `/catalog`, and `/zen/catalog` endpoints; omit it to validate live upstream parsing/ranking only.

The regression suite covers the Console API-first catalog, all three plan tiers and query selection, structured context/UTC/cache-write regimes, canonical identity, privacy flags, last-good downgrade guards, old-snapshot compatibility, hot per-source validation timestamps without full-snapshot writes, public catalog/usage-yield provenance and stale semantics, pinned 16-shape calibration disclosure, expected-weekly versus instant pricing, Telegram grouping, conditional-request hot paths, and Zen docs/API/landing parsing. Syntax and TypeScript checks use cross-platform Node and `tsconfig.json`, so `npm run validate` works on Windows PowerShell as well as Linux CI.

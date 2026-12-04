// Console API-first Usage Yield. The catalog supplies rates and plan-specific
// allowances; the workload is a pinned benchmark, NOT current provider telemetry.
// Keep the 16 tuples synchronized with OpenFork's FALLBACK_WORKLOAD_CORPUS
// (fallback-16-aug26). This enables reproducible cross-product comparisons.
import {buildStandardWorkloadCorpus} from "./usage-yield-core.js";
import {canonicalModelKey} from "./parsers.js";
import {GO_PLANS,hasUsablePricing,isFree,isQuotaExempt,priceTokens,windowBudget} from "./console-economics.js";

const SHAPES = Object.freeze([
  [390,32500,120],[1000,55000,200],[700,52000,150],[1000,50000,220],
  [1050,76500,300],[870,55000,200],[920,88900,200],[750,82000,290],
  [410,71300,310],[510,56000,190],[300,55000,125],[620,71400,300],
  [830,71500,295],[790,86000,305],[420,66000,200],[500,57000,190],
]);
const SOURCE_URLS = Object.freeze({
  go:"https://opencode.ai/inference/go/v1/models",
  zen:"https://opencode.ai/inference/v1/models",
});
const MAX_SNAPSHOT_AGE_MS=30*60*1000;
const EPS=1e-12;
const corpus=buildStandardWorkloadCorpus(Object.fromEntries(SHAPES.map(([inputTokens,cachedTokens,outputTokens],i)=>["benchmark-"+(i+1),{inputTokens,cachedTokens,outputTokens}])));
const calibration={...corpus,basis:"standardized-workload-prior",fingerprint:"fallback-16-aug26",source:"pinned-historical-benchmark-prior",currentlyPublished:false,note:"16 pinned historical benchmark shapes used for reproducible cross-product comparisons; this is not current provider telemetry or a currently published Go request-profile table.",stats:{...corpus.stats,sourceProfiles:0}};

/** @param {number[]} values */
function median(values){
  if(!values.length)return null;
  const v=[...values].sort((a,b)=>a-b),i=Math.floor(v.length/2);
  return v.length%2?v[i]:(v[i-1]+v[i])/2;
}
/** @param {number|null} v */
function inverse(v){return v>0?1/v:null;}
/** @param {any} model @param {number} at @param {boolean} instant */
function prices(model,at,instant){
  return corpus.workloads.map(w=>priceTokens(model,{input:w.inputTokens,cacheRead:w.cachedTokens,cacheWrite:0,output:w.outputTokens,reasoning:0},instant?at:undefined,{referenceAt:at,serviceTier:"standard",batch:false}));
}
/** @param {any[]} values */
function complete(values){return values.length===SHAPES.length&&values.every(n=>Number.isFinite(n)&&n>=0);}
/** @param {number[]} costs @param {string} band */
function band(costs,band){
  const rows=costs.filter((_,i)=>corpus.workloads[i].band===band);
  const cost=median(rows);
  return {cost,requestsPerDollar:inverse(cost),workloads:rows.length};
}
/** @param {any} model @param {number} cost @param {number|null} instant @param {string} plan */
function capacity(model,cost,instant,plan){
  const month=windowBudget(model,"month",plan),week=windowBudget(model,"week",plan),five=windowBudget(model,"5h",plan);
  if(!(month>0&&week>0&&five>0))return null;
  const instantUsable=Number.isFinite(instant)&&instant>0;
  return {
    plan,
    includedUsageUsd:month,
    documentedIncludedUsageUsd:month,
    // "current/expected" capacity uses the published weekly schedule evaluated
    // against the pinned workload. "instantaneous" uses the exact catalog
    // observation time, so a peak/off-peak or date multiplier is not hidden.
    fiveHourEquivalentRequests:five/cost,
    baseFiveHourEquivalentRequests:five/cost,
    currentFiveHourEquivalentRequests:five/cost,
    baseMonthlyEquivalentRequests:month/cost,
    monthlyEquivalentRequests:month/cost,
    weeklyEquivalentRequests:week/cost,
    expectedWeeklyFiveHourEquivalentRequests:five/cost,
    expectedWeeklyEquivalentRequests:week/cost,
    expectedMonthlyEquivalentRequests:month/cost,
    instantaneousCostPerEquivalentRequest:instantUsable?instant:null,
    instantaneousFiveHourEquivalentRequests:instantUsable?five/instant:null,
    instantaneousWeeklyEquivalentRequests:instantUsable?week/instant:null,
    instantaneousMonthlyEquivalentRequests:instantUsable?month/instant:null,
    promotionMultiplier:1,
    publishedFiveHourRequests:null,
    publishedWeeklyRequests:null,
    publishedMonthlyRequests:null,
    basis:"official-catalog-standardized-workload",
  };
}
/** @param {any[]} entries @param {(entry:any)=>number|null|undefined} metric */
function ranked(entries,metric){
  const rows=entries.filter(e=>Number.isFinite(metric(e))).sort((a,b)=>metric(b)-metric(a)||a.id.localeCompare(b.id));
  let prior=null,rank=0;
  const groups=new Map();
  const out=new Map();
  rows.forEach((entry,i)=>{
    const v=metric(entry);
    if(prior===null||Math.abs(v-prior)>EPS)rank=i+1;
    out.set(entry.id,{rank,total:rows.length,tieCount:1,value:v});
    groups.set(rank,(groups.get(rank)??0)+1);
    prior=v;
  });
  for(const row of out.values())row.tieCount=groups.get(row.rank);
  return {rows,byId:out};
}
/** @param {any[]} entries */
function lookup(entries){
  const byKey=new Map(),ambiguous=new Set();
  for(const e of entries)byKey.set("id:"+e.id,e);
  for(const e of entries)for(const key of new Set([canonicalModelKey(e.id),canonicalModelKey(e.name)])){
    if(!key||ambiguous.has(key))continue;
    if(byKey.has(key)&&byKey.get(key)!==e){byKey.delete(key);ambiguous.add(key);}
    else byKey.set(key,e);
  }
  return byKey;
}

/**
 * @param {any} snapshot
 * @param {"go"|"zen"} kind
 * @param {{plan?:string,now?:number}} [options]
 */
export function buildConsoleUsageRanking(snapshot,kind,{plan="go",now=Date.now()}={}){
  const models=snapshot?.api?.catalog;
  // Old snapshots still use the historical HTML ranking path. An explicitly
  // present but empty catalog is not legacy evidence and must fail closed.
  if(!Array.isArray(models))return null;
  if(kind==="go"&&!GO_PLANS.includes(plan))throw new Error("Unknown Go plan");
  const catalogSource=snapshot.api.catalogSource??"unknown";
  const catalogTimeBasis=snapshot.api.catalogFetchedAt?"catalogFetchedAt":snapshot.checkedAt?"checkedAt-fallback":null;
  const checkedAt=snapshot.api.catalogFetchedAt??snapshot.checkedAt;
  const observedAt=typeof checkedAt==="number"?checkedAt:Date.parse(checkedAt??"");
  const knownTime=Number.isFinite(observedAt)&&observedAt>0&&observedAt<=now+300000;
  const ageMs=knownTime?Math.max(0,now-observedAt):null;
  const catalogStale=catalogSource==="last-good"||(knownTime&&ageMs>MAX_SNAPSHOT_AGE_MS);
  const freshness=catalogSource==="last-good"?"stale":knownTime?(catalogStale?"stale":"snapshot-recent"):"unknown";
  const catalogState=catalogSource==="last-good"?"last-good":knownTime?(catalogStale?"stale":"recent"):"unknown";
  const stale=catalogStale||!knownTime;
  // Evaluate date-based prices at the catalog observation, not at an invented
  // current date when replaying a historical snapshot. A fallback to checkedAt
  // is exposed in provenance rather than being presented as catalog freshness.
  const at=knownTime?observedAt:now;
  /** @type {any[]} */
  const entries=[];
  for(const model of models){
    if(!model||typeof model.id!=="string"||model.type!=="chat")continue;
    const name=typeof model.name==="string"&&model.name?model.name:model.id;
    const entry={
      id:model.id,name,rank:null,total:0,tieCount:1,
      basis:"usage-yield-v2",
      economicsBasis:"official-console-catalog",class:"unranked",
      free:false,quotaExempt:false,score:null,costPerEquivalentRequest:null,
      requestsPerDollar:null,minCost:null,maxCost:null,variantCount:0,
      confidence:"low",warnings:[],
      workloadCoverage:0,
      fractionOfBest:null,costMultipleVsBest:null,
      goCapacity:null,goCapacityByPlan:null,
    };
    if(catalogState==="last-good")entry.warnings.push("Structured Console catalog is last-good from an earlier API observation; this is stale even when snapshot checkedAt is recent.");
    else if(freshness!=="snapshot-recent")entry.warnings.push("Catalog observation is "+freshness+"; this is not a fresh live price quote.");
    else if(catalogTimeBasis==="checkedAt-fallback")entry.warnings.push("Catalog freshness falls back to snapshot checkedAt because no catalogFetchedAt is stored; treat it as compatibility evidence, not a new API fetch.");
    const usable=hasUsablePricing(model);
    const exempt=kind==="go"&&isQuotaExempt(model);
    if(exempt){
      Object.assign(entry,{class:"quota-exempt",free:true,quotaExempt:true,confidence:freshness==="snapshot-recent"?"high":"medium",score:0,costPerEquivalentRequest:0,minCost:0,maxCost:0});
      entry.warnings.push("Zero published text rates and null Go allowance; independent availability/rate limits are not established.");
      entries.push(entry);continue;
    }
    if(usable&&isFree(model)){
      Object.assign(entry,{class:"free-limited-unknown",free:true,confidence:"medium",score:0,costPerEquivalentRequest:0,minCost:0,maxCost:0});
      entry.warnings.push("Free text rates do not establish unlimited request capacity.");
      entries.push(entry);continue;
    }
    if(!usable){
      entry.warnings.push("Missing or unsupported structured pricing.");
      entries.push(entry);continue;
    }
    const expected=prices(model,at,false),instant=prices(model,at,true);
    entry.workloadCoverage=expected.filter(n=>Number.isFinite(n)&&n>=0).length/SHAPES.length;
    if(!complete(expected)||!(median(expected)>0)){
      entry.warnings.push("The full reference workload cannot be priced; no comparable rank.");
      entries.push(entry);continue;
    }
    const cost=median(expected),instantCost=complete(instant)?median(instant):null;
    const byPlan=kind==="go"?Object.fromEntries(GO_PLANS.map(p=>[p,capacity(model,cost,instantCost,p)])):null;
    if(kind==="go"&&!byPlan[plan]){
      entry.warnings.push("Selected plan has no verified positive model allowance.");
      entries.push(entry);continue;
    }
    Object.assign(entry,{
      class:"paid",confidence:freshness==="snapshot-recent"?"high":freshness==="stale"?"low":"medium",
      score:cost,costPerEquivalentRequest:cost,requestsPerDollar:inverse(cost),
      expectedWeeklyCostPerEquivalentRequest:cost,
      expectedWeeklyRequestsPerDollar:inverse(cost),
      instantaneousCostPerEquivalentRequest:instantCost,
      instantaneousRequestsPerDollar:inverse(instantCost),
      minCost:Math.min(...expected),maxCost:Math.max(...expected),variantCount:1,
      workload:{
        corpusSize:SHAPES.length,
        light:band(expected,"light"),typical:band(expected,"typical"),heavy:band(expected,"heavy"),
        instantLight:band(instant,"light"),instantTypical:band(instant,"typical"),instantHeavy:band(instant,"heavy"),
      },
      regimes:{
        basis:"structured-catalog",serviceTier:"standard",batch:false,
        expectedTimeBasis:"published-weekly-schedule",
        instantTimeBasis:"exact-catalog-observation",
        expectedCostPerEquivalentRequest:cost,
        instantaneousCostPerEquivalentRequest:instantCost,
      },
      goCapacity:kind==="go"?byPlan[plan]:null,goCapacityByPlan:byPlan,
    });
    entries.push(entry);
  }
  const paid=entries.filter(e=>e.class==="paid");
  const metric=kind==="go"?(e=>e.goCapacity?.monthlyEquivalentRequests):(e=>e.requestsPerDollar);
  const ranking=ranked(paid,metric),five=kind==="go"?ranked(paid,e=>e.goCapacity?.currentFiveHourEquivalentRequests):null;
  const best=ranking.rows.length?metric(ranking.rows[0]):null;
  const planRankings=kind==="go"?Object.fromEntries(GO_PLANS.map(p=>[p,ranked(paid,e=>e.goCapacityByPlan?.[p]?.monthlyEquivalentRequests)])):null;
  for(const e of entries){
    const row=ranking.byId.get(e.id);
    e.total=ranking.rows.length;
    if(!row)continue;
    Object.assign(e,row,{rankBasis:kind==="go"?"go-capacity":"paid-yield",fractionOfBest:best>0?row.value/best:null,costMultipleVsBest:row.value>0&&best>0?best/row.value:null,valuePercentile:(row.total-row.rank+1)/row.total*100});
    if(five){
      const f=five.byId.get(e.id);
      Object.assign(e,{currentFiveHourRank:f?.rank??null,currentFiveHourTotal:f?.total??0,currentFiveHourTieCount:f?.tieCount??1,
        planRanks:Object.fromEntries(GO_PLANS.map(p=>[p,planRankings[p].byId.get(e.id)?.rank??null]))});
    }
  }
  return {
    schema:2,basis:"usage-yield-v2",economicsBasis:"official-console-catalog",
    rankScope:kind==="go"?"go-standardized-monthly-capacity":"paid-standardized-requests-per-dollar",
    ...(kind==="go"?{plan,plans:GO_PLANS}:{}),
    provenance:{
      catalogUrl:SOURCE_URLS[kind],
      catalogSource,
      catalogState,
      catalogFetchedAt:snapshot.api.catalogFetchedAt??null,
      catalogTimeBasis,
      snapshotCheckedAt:snapshot.checkedAt??null,
      semanticCheckedAt:snapshot.validation?.semanticCheckedAt??snapshot.checkedAt??null,
      sourceValidatedAt:snapshot.validation?.sourceValidatedAt??null,
      catalogObservedAt:knownTime?new Date(observedAt).toISOString():null,
      ageMs,
      freshness,
      stale,
      staleReason:catalogSource==="last-good"?"last-good-catalog":knownTime&&ageMs>MAX_SNAPSHOT_AGE_MS?"catalog-age":!knownTime?"unknown-catalog-time":null,
      workloadSource:"standardized-workload-prior",
      workloadFingerprint:calibration.fingerprint,
      workloadCurrentlyPublished:false,
      priceBasis:"USD per million tokens; expected weekly schedule vs exact catalog-observation instant; standard non-batch service",
      expectedTimeBasis:"published-weekly-schedule",
      instantTimeBasis:"exact-catalog-observation",
    },
    calibration,entries,paidEntries:ranking.rows,
    freeEntries:entries.filter(e=>e.free),quotaExemptEntries:entries.filter(e=>e.quotaExempt),
    unrankedEntries:entries.filter(e=>e.class==="unranked"),
    byKey:lookup(entries),total:ranking.rows.length,
  };
}

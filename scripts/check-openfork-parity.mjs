// Optional cross-repository compatibility gate. Run with Bun (OpenFork's
// TypeScript runtime), not Node. No network is used unless --live is given.
// Both products must implement the same Go economic contract independently;
// neither production deployment depends on a sibling checkout.
import {readFile} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {decodeConsoleCatalog,priceTokens as watchPrice,windowBudget as watchBudget,isQuotaExempt as watchExempt} from "../src/console-economics.js";
import {buildConsoleUsageRanking} from "../src/console-usage-yield.js";

const here=path.dirname(fileURLToPath(import.meta.url));
const args=process.argv.slice(2);
const argIndex=args.indexOf("--openfork");
const root=path.resolve(here,argIndex>=0?args[argIndex+1]:"../../opencode");
const load=p=>import(pathToFileURL(path.join(root,p)).href);
const {decodeCatalog,priceTokens:forkPrice,windowBudget:forkBudget,isQuotaExempt:forkExempt}=await load("packages/schema/src/model-select/go-catalog.ts");
const {FALLBACK_WORKLOAD_CORPUS:corpus}=await load("packages/schema/src/model-select/usage-yield.ts");
const {fromCatalog}=await load("packages/opencode/src/capacity/go-prior.ts");
const plans=["go","go-plus","go-teams"];
const windows=["5h","week","month"];
const stamps=[
  undefined,
  ...["2026-11-30T00:59:59Z","2026-11-30T01:00:00Z","2026-11-30T03:59:59Z","2026-11-30T04:00:00Z","2026-11-30T06:00:00Z","2026-11-30T10:00:00Z","2026-12-05T02:00:00Z","2026-12-06T07:00:00Z"].map(Date.parse),
];
const scenarios=[
  ...corpus.map(w=>({input:w.freshInputTokens,cacheRead:w.cachedReadTokens,cacheWrite:w.cacheWriteTokens??0,output:w.outputTokens,reasoning:0})),
  ...[100000,100001,200000,200001,256000,256001,262144,262145,272000,272001,1048576,1048577].map(input=>({input:1000,cacheRead:input-1000,cacheWrite:0,output:100,reasoning:5})),
  {input:1000,cacheRead:2000,cacheWrite:5000,output:300,reasoning:200},
  {input:10,cacheRead:0,cacheWrite:0,output:5,reasoning:0},
];
const inputs=[{label:"captured fixture",raw:JSON.parse(await readFile(path.join(here,"../test/fixtures/inference-go-models.json"),"utf8"))}];
if(args.includes("--live")){
  const response=await fetch("https://opencode.ai/inference/go/v1/models",{signal:AbortSignal.timeout(8000)});
  if(!response.ok)throw Error("Go catalog HTTP "+response.status);
  inputs.push({label:"live public catalog",raw:await response.json()});
}
let failed=false;
for(const {label,raw} of inputs){
  const fork=decodeCatalog(raw),watch=decodeConsoleCatalog(raw);
  const byId=new Map(watch.map(m=>[m.id,m]));
  const mismatches=[];
  let checks=0;
  function check(id,field,a,b){
    checks++;
    const same=typeof a==="number"&&typeof b==="number"?Math.abs(a-b)<=1e-12+1e-10*Math.max(Math.abs(a),Math.abs(b)):a===b;
    if(!same)mismatches.push({id,field,openfork:a??null,watcher:b??null});
  }
  check("catalog","count",fork.length,watch.length);
  for(const model of fork){
    const w=byId.get(model.id);
    check(model.id,"exists",true,!!w);
    if(!w)continue;
    check(model.id,"type",model.type,w.type);
    check(model.id,"contextLimit",model.contextLimit,w.contextLimit);
    check(model.id,"training",model.training,w.training);
    check(model.id,"zdr",model.zdr,w.zdr);
    check(model.id,"limitedRegions",model.limitedRegions,w.limitedRegions);
    check(model.id,"quotaExempt",forkExempt(model),watchExempt(w));
    for(const p of plans)for(const win of windows)check(model.id,p+"/"+win,forkBudget(model,win,p),watchBudget(w,win,p));
    if(model.type==="chat")for(const [i,t] of scenarios.entries())for(const at of stamps)check(model.id,"price/"+i+"/"+at,forkPrice(model,t,at),watchPrice(w,t,at));
  }
  const priors=fromCatalog(fork);
  for(const plan of plans){
    const now=Date.now();
    const ranking=buildConsoleUsageRanking({checkedAt:new Date(now).toISOString(),api:{catalog:watch,catalogFetchedAt:new Date(now).toISOString(),catalogSource:"api"}},"go",{plan,now});
    const ranked=new Map(ranking.paidEntries.map(e=>[e.id,e]));
    check("ranking/"+plan,"metered chat count",priors.length,ranked.size);
    for(const prior of priors){
      const e=ranked.get(prior.modelID);
      check(prior.modelID,plan+"/ranked",true,!!e);
      if(!e)continue;
      check(prior.modelID,plan+"/reference cost",prior.referenceCost,e.costPerEquivalentRequest);
      for(const [win,field] of [["5h","fiveHourEquivalentRequests"],["week","weeklyEquivalentRequests"],["month","monthlyEquivalentRequests"]])check(prior.modelID,plan+"/"+win+"/capacity",forkBudget(prior.catalog,win,plan)/prior.referenceCost,e.goCapacity[field]);
    }
  }
  console.log(JSON.stringify({label,models:fork.length,meteredChatPriors:priors.length,checks,mismatchCount:mismatches.length,mismatches:mismatches.slice(0,20)},null,2));
  failed||=mismatches.length>0;
}
if(failed)process.exitCode=1;

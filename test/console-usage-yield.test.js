import {test} from "node:test";
import assert from "node:assert/strict";
import {decodeConsoleCatalog} from "../src/console-economics.js";
import {buildConsoleUsageRanking} from "../src/console-usage-yield.js";
import {buildGoUsageYieldRanking,buildZenUsageYieldRanking,usageYieldFor} from "../src/usage-yield.js";

const checkedAt="2026-12-03T12:00:00Z",now=Date.parse(checkedAt);
const m=(id,input,output,allowance={"go":10,"go-plus":40,"go-teams":15},extra={})=>({id,name:id,type:"chat",object:"model",cost:{text:{input:{price:input,cache:{read:input/10}},output:{price:output}}},go:{monthly_usage:allowance},limit:{context:1000000},...extra});
const source=(data,kind="go")=>({checkedAt,api:{catalog:decodeConsoleCatalog({object:"list",data},{kind})},docs:{requests:{},profiles:{},pricing:{}}});
test("official catalog ranks comparable chat work, with all three plan budgets",()=>{
 const s=source([m("cheap",1,2),m("larger-allowance",2,4,{"go":30,"go-plus":80,"go-teams":20}),m("free",0,0,null),m("embedding",1,0,{"go":10,"go-plus":40,"go-teams":15},{type:"embedding"})]);
 const r=buildConsoleUsageRanking(s,"go",{now});
 assert.equal(r.provenance.freshness,"snapshot-recent");
 assert.equal(r.calibration.basis,"standardized-workload-prior");
 assert.equal(r.calibration.workloads.length,16);
 assert.equal(r.calibration.stats.sourceProfiles,0);
 assert.equal(r.entries.length,3);
 assert.equal(r.paidEntries[0].id,"larger-allowance");
 const cheap=usageYieldFor(r,"cheap");
 assert.equal(cheap.goCapacity.includedUsageUsd,10);
 assert.equal(cheap.goCapacityByPlan["go-plus"].includedUsageUsd,40);
 assert.equal(cheap.goCapacityByPlan["go-teams"].includedUsageUsd,15);
 assert.equal(cheap.goCapacity.monthlyEquivalentRequests/cheap.goCapacity.currentFiveHourEquivalentRequests,5);
 assert.equal(cheap.planRanks["go-teams"],1);
 assert.equal(r.quotaExemptEntries[0].id,"free");
 assert.equal(r.quotaExemptEntries[0].free,true);
 assert.equal(r.quotaExemptEntries[0].goCapacity,null);
 const teams=buildConsoleUsageRanking(s,"go",{now,plan:"go-teams"});
 assert.equal(teams.paidEntries[0].id,"cheap");
 assert.throws(()=>buildConsoleUsageRanking(s,"go",{plan:"fake"}),/Unknown Go plan/);
 assert.equal(buildGoUsageYieldRanking(s).economicsBasis,"official-console-catalog");
});
test("missing dimensions, incomplete context and absent allowance fail closed",()=>{
 const rows=[m("valid",1,2),m("missing",1,2,undefined,{cost:{text:{input:{price:1},output:{price:2}}}}),m("short",1,2,undefined,{limit:{context:10000}}),m("no-allowance",1,2,null)];
 const r=buildConsoleUsageRanking(source(rows),"go",{now:now+3600000});
 assert.equal(r.provenance.freshness,"stale");
 assert.equal(r.paidEntries.length,1);
 assert.deepEqual(r.unrankedEntries.map(e=>e.id).sort(),["missing","no-allowance","short"]);
 assert.equal(usageYieldFor(r,"missing").costPerEquivalentRequest,null);
 assert.ok(usageYieldFor(r,"valid").warnings.some(w=>w.includes("stale")));
});
test("Zen uses the same pinned coding workload, not a Go allowance or stale profiles",()=>{
 const s=source([m("cheap",1,2),m("costly",2,4),m("free",0,0,null)],"zen");
 const r=buildZenUsageYieldRanking(s,{docs:{profiles:{fake:{inputTokens:1,cachedTokens:1,outputTokens:1}}}});
 assert.equal(r.paidEntries[0].id,"cheap");
 assert.equal(r.paidEntries[0].goCapacity,null);
 assert.equal(r.calibration.workloads.length,16);
 assert.equal(r.freeEntries[0].class,"free-limited-unknown");
 assert.equal(r.quotaExemptEntries.length,0);
});
test("lookup prioritizes exact IDs and refuses ambiguous names",()=>{
 const a=m("foo-a",1,2),b=m("foo-b",2,4);
 a.name=b.name="Shared name";
 const r=buildConsoleUsageRanking(source([a,b]),"go",{now});
 assert.equal(usageYieldFor(r,"foo-a").id,"foo-a");
 assert.equal(usageYieldFor(r,"Shared name"),null);
});
test("an explicit empty catalog cannot revive obsolete HTML ranking",()=>{
 const r=buildGoUsageYieldRanking({checkedAt,api:{catalog:[]},docs:{requests:{old:{requestsMonth:100}}}});
 assert.equal(r.total,0);
 assert.equal(r.economicsBasis,"official-console-catalog");
});

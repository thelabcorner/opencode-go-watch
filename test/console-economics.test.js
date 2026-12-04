import {test} from "node:test";
import assert from "node:assert/strict";
import {decodeConsoleCatalog,hasUsablePricing,isFree,isQuotaExempt,priceTokens,windowBudget} from "../src/console-economics.js";

const plan={"go":100,"go-plus":200,"go-teams":105};
const peak={when:{utc_days:{in:["mon","tue","wed","thu","fri"]},any:[{all:[{utc_hours:{gte:"01:00"}},{utc_hours:{lt:"04:00"}}]},{all:[{utc_hours:{gte:"06:00"}},{utc_hours:{lt:"10:00"}}]}]},factor:2};
const model=(id,cost,go={monthly_usage:plan,training:false,zdr:true,limited_regions:false},extra={})=>({id,object:"model",name:id,type:"chat",cost,go,limit:{context:1000000},...extra});
const text=(input,output,multipliers)=>({text:{input,output},...(multipliers?{multipliers}:{})});
const flash=model("deepseek-v4.1-flash",text({price:.15,cache:{read:.003}},{price:.6},[peak]));
const hy=model("hy4-flash",text({price:.07,cache:{read:.003}},{price:.281}));
const free=model("beam-contributor",text({price:0,cache:{read:0}},{price:0}),{monthly_usage:null,training:true,zdr:false,limited_regions:true});
const luna=model("gpt-6-luna",text({price:.1,cache:{read:.01,write:{"30m":.125,"12h":.25}},overrides:[{when:{context:{gt:272000}},price:.2,cache:{read:.02,write:{"30m":.25,"12h":.5}}}]},{price:.5,overrides:[{when:{context:{gt:272000}},price:.75}]}),{monthly_usage:{"go":15,"go-plus":60,"go-teams":20}});
const doc=(...data)=>({object:"list",data});
const close=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-12,`${actual} != ${expected}`);
const t={input:410,cacheRead:71300,cacheWrite:0,output:310,reasoning:0};

test("preserves identities and all plan allowances; free does not imply unrestricted availability",()=>{
 const rows=decodeConsoleCatalog(doc(flash,hy,free,luna));
 assert.deepEqual(rows.map(x=>x.id),["beam-contributor","deepseek-v4.1-flash","gpt-6-luna","hy4-flash"]);
 const beam=rows[0],deep=rows[1];
 assert.equal(isFree(beam),true);assert.equal(isQuotaExempt(beam),true);
 assert.equal(beam.training,true);assert.equal(beam.zdr,false);assert.equal(beam.limitedRegions,true);
 assert.equal(windowBudget(beam,"5h"),undefined);
 assert.equal(windowBudget(deep,"5h","go"),20);
 assert.equal(windowBudget(deep,"week","go-plus"),100);
 assert.equal(windowBudget(deep,"month","go-teams"),105);
 assert.equal(windowBudget(deep,"month","bogus"),undefined);
 assert.equal(JSON.parse(JSON.stringify(rows))[1].monthlyUsage["go-plus"],200);
});

test("uses exact UTC boundaries and weekly expected peak mix",()=>{
 const deep=decodeConsoleCatalog(doc(flash))[0];
 const base=(410*.15+71300*.003+310*.6)/1e6;
 for(const [stamp,factor] of [["2026-11-30T00:59:59Z",1],["2026-11-30T01:00:00Z",2],["2026-11-30T03:59:59Z",2],["2026-11-30T04:00:00Z",1],["2026-11-30T06:00:00Z",2],["2026-11-30T10:00:00Z",1],["2026-12-05T06:00:00Z",1]]) close(priceTokens(deep,t,Date.parse(stamp)),base*factor);
 close(priceTokens(deep,t),base*(133+35*2)/168);
 const sibling=decodeConsoleCatalog(doc(model("other",text({price:1,cache:{read:.1}},{price:2},[peak]))))[0];
 close(priceTokens(sibling,t,Date.parse("2026-11-30T01:00:00Z")),(410+71300*.1+620)*2/1e6);
});

test("selects matching context price and handles cache write conservatively",()=>{
 const m=decodeConsoleCatalog(doc(luna))[0];
 const low={input:1000,cacheRead:270000,cacheWrite:1000,output:100,reasoning:20};
 close(priceTokens(m,low),(1000*.1+270000*.01+1000*.25+120*.5)/1e6);
 const high={...low,input:1001};
 close(priceTokens(m,high),(1001*.2+270000*.02+1000*.5+120*.75)/1e6);
 assert.equal(priceTokens(m,{...low,cacheRead:2000000}),undefined);
});

test("malformed and undocumented regimes do not become free or silently priced",()=>{
 const unknown=model("unknown",text({price:1},{price:2},[{when:{future_condition:true},factor:.5}]));
 const missing=model("missing",text({price:1},{price:2}));
 const malformed=model("missing-cache",text({price:0,cache:{read:"free"}},{price:0}),{monthly_usage:null});
 const rows=decodeConsoleCatalog(doc(flash,unknown,missing,malformed));
 const by=Object.fromEntries(rows.map(x=>[x.id,x]));
 assert.equal(hasUsablePricing(by.unknown),false);
 assert.equal(priceTokens(by.unknown,t),undefined);
 assert.equal(priceTokens(by.missing,t),undefined);
 assert.equal(isQuotaExempt(by["missing-cache"]),false);
 assert.equal(priceTokens(by[flash.id],{...t,cacheWrite:1}),undefined);
 assert.throws(()=>decodeConsoleCatalog(doc(flash,flash)),/duplicate/);
 assert.throws(()=>decodeConsoleCatalog(doc({id:"bare",object:"model"})),/no usable/);
 assert.throws(()=>decodeConsoleCatalog(doc()),/Invalid/);
});

test("keeps nonchat identity separate and supports Zen without Go allowances",()=>{
 const nonchat=model("embedding",text({price:.01},{price:0}),{monthly_usage:plan},{type:"embedding"});
 const zen=decodeConsoleCatalog(doc({...hy,go:undefined},nonchat),{kind:"zen"});
 assert.equal(zen.length,2);assert.equal(zen[0].type,"embedding");
 assert.equal(zen[1].monthlyUsage,undefined);assert.equal(isQuotaExempt(zen[1]),false);
 assert.equal(hasUsablePricing(zen[1]),true);
 assert.throws(()=>decodeConsoleCatalog(doc({...hy,go:undefined})),/no usable/);
});

test("standard Zen pricing excludes optional service-tier/batch multipliers, honors date expiry and text factors",()=>{
 const m=model("zen-chat",text({price:1,cache:{read:.1,write:.2}},{price:2},[
   {when:{service_tier:{equals:"fast"},date:{lt:"2027-03-01"}},factor:{text:3}},
   {when:{service_tier:{equals:"fast"},date:{gte:"2027-03-01"}},factor:{text:6}},
   {when:{batch:{equals:true}},factor:{text:{input:{price:.5,cache:{read:.25}},output:.5},audio:2}},
   {when:{date:{lt:"2026-12-01"}},factor:.5},
 ]));
 const row=decodeConsoleCatalog(doc(m),{kind:"zen"})[0];
 const x={input:100,cacheRead:100,cacheWrite:100,output:50};
 const base=(100+10+20+100)/1e6;
 close(priceTokens(row,x,Date.parse("2026-12-01T00:00:00Z")),base);
 close(priceTokens(row,x,Date.parse("2026-11-30T23:59:59Z")),base*.5);
 close(priceTokens(row,x,Date.parse("2027-02-28T23:59:59Z"),{serviceTier:"fast"}),base*3);
 close(priceTokens(row,x,Date.parse("2027-03-01T00:00:00Z"),{serviceTier:"fast"}),base*6);
 close(priceTokens(row,x,undefined,{batch:true,referenceAt:Date.parse("2026-12-03")}), (50+2.5+20+50)/1e6);
});

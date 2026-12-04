// Structured public OpenCode Console economics. Rates are USD per million
// tokens; Go allowances are model-specific equivalents of one shared budget.
// Source: https://opencode.ai/docs/console/api/models and /docs/console/go/.
// Keep JSON data serializable for watcher snapshots; compiled predicates are
// process-local only. Unknown pricing is never represented as a zero rate.
/** @typedef {{input:number,cacheRead:number,cacheWrite:number,output:number,reasoning?:number}} Tokens */
/** @typedef {{price?:number,read?:number,write?:number}} Price */
/** @typedef {{context:number,day:number,minute:number,date:number,serviceTier:string,batch:boolean}} Conditions */
/** @typedef {{input:number,read:number,write:number,output:number}} Factors */
/** @typedef {{test:(c:Conditions)=>boolean,boundaries:number[]}} Predicate */
/** @typedef {{base:Price,overrides:{when:Predicate,value:Price}[]}} Term */
/** @typedef {{input:Term,output:Term,multipliers:{when:Predicate,factor:Factors}[],boundaries:number[]}} Pricing */
/** @typedef {{id:string,name:string,type:string,monthlyUsage?:Record<string,number>|null,cost?:any,training?:boolean,zdr?:boolean,limitedRegions?:boolean,contextLimit?:number}} ConsoleModel */

export const GO_PLANS = ["go", "go-plus", "go-teams"];
export const WINDOW_FRACTIONS = Object.freeze({"5h":0.2,week:0.5,month:1});
const DAYS = ["sun","mon","tue","wed","thu","fri","sat"];
const DAY = 1440, WEEK = 10080;
const OPS = ["gt","gte","lt","lte"];
/** @param {any} x @returns {Record<string,any>|undefined} */
const object = x => x && typeof x === "object" && !Array.isArray(x) ? x : undefined;
/** @param {any} x @returns {number|undefined} */
const nonnegative = x => typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined;
/** @param {any} x @returns {number|undefined} */
const positive = x => nonnegative(x) !== undefined && x > 0 ? x : undefined;
/** @param {any} x */
function minute(x) {
  if (typeof x !== "string" || !/^\d{2}:\d{2}$/.test(x)) return undefined;
  const [h,m] = x.split(":").map(Number);
  return h === 24 && m === 0 ? DAY : h < 24 && m < 60 ? h*60+m : undefined;
}
/** @param {string} op @param {number} a @param {number} b */
function compare(op,a,b) {
  return op === "gt" ? a>b : op === "gte" ? a>=b : op === "lt" ? a<b : op === "lte" ? a<=b : false;
}
/** @param {any} raw @param {number} depth @returns {Predicate|undefined} */
function condition(raw,depth=0) {
  const spec=object(raw);
  if (!spec || !Object.keys(spec).length || depth>8) return undefined;
  /** @type {((c:Conditions)=>boolean)[]} */
  const tests=[];
  /** @type {number[]} */
  const boundaries=[];
  for (const [key,value] of Object.entries(spec)) {
    if (key === "any" || key === "all") {
      if (!Array.isArray(value) || !value.length || value.length>32) return undefined;
      const children=value.map(v=>condition(v,depth+1));
      if (children.some(v=>!v)) return undefined;
      tests.push(c=>key==="all"?children.every(v=>v.test(c)):children.some(v=>v.test(c)));
      for(const child of children) boundaries.push(...child.boundaries);
      continue;
    }
    const clauses=object(value);
    if(!clauses || !Object.keys(clauses).length) return undefined;
    if(key==="utc_days") {
      if(Object.keys(clauses).length!==1 || !Array.isArray(clauses.in) || !clauses.in.length || !clauses.in.every(v=>DAYS.includes(v))) return undefined;
      const allowed=new Set(clauses.in); tests.push(c=>allowed.has(DAYS[c.day]));
    } else if(key==="service_tier" || key==="batch") {
      if(Object.keys(clauses).length!==1 || (key==="batch"?typeof clauses.equals!=="boolean":typeof clauses.equals!=="string"))return undefined;
      tests.push(c=>(key==="batch"?c.batch:c.serviceTier)===clauses.equals);
    } else if(key==="date") {
      for(const [op,v] of Object.entries(clauses)){
        if(!OPS.includes(op)||typeof v!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(v))return undefined;
        const stamp=Date.parse(v+"T00:00:00.000Z");
        if(!Number.isFinite(stamp)||new Date(stamp).toISOString().slice(0,10)!==v)return undefined;
        tests.push(c=>compare(op,c.date,stamp));
      }
    } else if(key==="context" || key==="utc_hours") {
      for(const [op,v] of Object.entries(clauses)) {
        const n=key==="context"?nonnegative(v):minute(v);
        if(!OPS.includes(op)||n===undefined||!Number.isInteger(n)) return undefined;
        if(key==="utc_hours") boundaries.push(n+(op==="gt"||op==="lte"?1:0));
        tests.push(c=>compare(op,key==="context"?c.context:c.minute,n));
      }
    } else return undefined; // e.g. unknown service tiers: fail closed
  }
  return {test:c=>tests.every(t=>t(c)),boundaries};
}
/** @param {any} raw */
function writeRate(raw) {
  const scalar=nonnegative(raw);
  if(scalar!==undefined) return scalar;
  const map=object(raw), entries=map?Object.entries(map):[];
  if(!entries.length||entries.length>16||entries.some(([key,value])=>!/^\d+[smhd]$/.test(key)||nonnegative(value)===undefined)) return undefined;
  // Unknown workload cache TTL: use the maximum published duration price,
  // never silently assume the cheapest one.
  return Math.max(...entries.map(([,v])=>v));
}
/** @param {Record<string,any>} raw @param {boolean} partial @returns {Price|undefined} */
function price(raw,partial) {
  /** @type {Price} */
  const out={};
  if("price" in raw) {
    out.price=nonnegative(raw.price);
    if(out.price===undefined) return undefined;
  } else if(!partial) return undefined;
  if("cache" in raw) {
    const c=object(raw.cache);
    if(!c||Object.keys(c).some(k=>!["read","write"].includes(k))) return undefined;
    if("read" in c) {out.read=nonnegative(c.read);if(out.read===undefined)return undefined;}
    if("write" in c) {out.write=writeRate(c.write);if(out.write===undefined)return undefined;}
  }
  return out;
}
/** @param {any} raw @returns {Term|undefined} */
function term(raw) {
  const spec=object(raw);
  if(!spec||Object.keys(spec).some(k=>!["price","cache","overrides"].includes(k))) return undefined;
  const base=price(spec,false);
  if(!base) return undefined;
  /** @type {Term["overrides"]} */
  const overrides=[];
  if("overrides" in spec) {
    if(!Array.isArray(spec.overrides)||spec.overrides.length>32)return undefined;
    for(const entry of spec.overrides) {
      const row=object(entry);
      if(!row||Object.keys(row).some(k=>!["when","price","cache"].includes(k)))return undefined;
      const when=condition(row.when), value=price(row,true);
      if(!when||!value||!Object.keys(value).length)return undefined;
      overrides.push({when,value});
    }
  }
  return {base,overrides};
}
/** @param {any} raw @returns {Factors|undefined} */
function textFactors(raw){
  const all=positive(raw);
  if(all!==undefined)return {input:all,read:all,write:all,output:all};
  const modalities=object(raw);
  if(!modalities||!Object.keys(modalities).length)return undefined;
  // Factors for other modalities do not apply to a text-only workload.
  if(!("text" in modalities))return {input:1,read:1,write:1,output:1};
  const scalar=positive(modalities.text);
  if(scalar!==undefined)return {input:scalar,read:scalar,write:scalar,output:scalar};
  const t=object(modalities.text);
  if(!t||Object.keys(t).some(k=>!["input","output"].includes(k)))return undefined;
  const f={input:1,read:1,write:1,output:1};
  if("input" in t){
    const n=positive(t.input);
    if(n!==undefined)f.input=f.read=f.write=n;
    else{
      const i=object(t.input);
      if(!i||Object.keys(i).some(k=>!["price","cache"].includes(k)))return undefined;
      if("price" in i){const v=positive(i.price);if(v===undefined)return undefined;f.input=v;}
      if("cache" in i){
        const c=object(i.cache);
        if(!c||Object.keys(c).some(k=>!["read","write"].includes(k)))return undefined;
        if("read" in c){const v=positive(c.read);if(v===undefined)return undefined;f.read=v;}
        if("write" in c){const v=positive(c.write);if(v===undefined)return undefined;f.write=v;}
      }
    }
  }
  if("output" in t){const n=positive(t.output);if(n===undefined)return undefined;f.output=n;}
  return f;
}
/** @param {any} raw @returns {Pricing|undefined} */
function compile(raw) {
  const spec=object(raw), text=object(spec?.text);
  if(!text)return undefined;
  const input=term(text.input), output=term(text.output);
  if(!input||!output)return undefined;
  /** @type {Pricing["multipliers"]} */
  const multipliers=[];
  if("multipliers" in spec) {
    if(!Array.isArray(spec.multipliers)||spec.multipliers.length>32)return undefined;
    for(const entry of spec.multipliers) {
      const row=object(entry);
      if(!row||Object.keys(row).some(k=>!["when","factor"].includes(k)))return undefined;
      const when=condition(row.when), factor=textFactors(row.factor);
      if(!when||factor===undefined)return undefined;
      multipliers.push({when,factor});
    }
  }
  const dayBoundaries=new Set([0,DAY]);
  for(const entry of [...input.overrides,...output.overrides,...multipliers]) for(const n of entry.when.boundaries) if(n>0&&n<DAY)dayBoundaries.add(n);
  const boundaries=new Set([0,WEEK]);
  for(let d=0;d<7;d++)for(const n of dayBoundaries)boundaries.add(d*DAY+n);
  if(boundaries.size>1024)return undefined;
  return {input,output,multipliers,boundaries:[...boundaries].sort((a,b)=>a-b)};
}
/** @type {WeakMap<object,Pricing|null>} */
const compiled = new WeakMap();
/** @param {ConsoleModel} model */
function pricing(model) {
  if(!compiled.has(model))compiled.set(model,compile(model.cost)??null);
  return compiled.get(model)??undefined;
}
/** @param {any} raw @returns {ConsoleModel["monthlyUsage"]} */
function allowance(raw) {
  if(raw===null)return null;
  const o=object(raw);
  if(!o||GO_PLANS.some(p=>positive(o[p])===undefined))return undefined;
  return Object.fromEntries(GO_PLANS.map(p=>[p,o[p]]));
}
/** @param {any} raw @param {{kind?:"go"|"zen"}} [options] @returns {ConsoleModel[]} */
export function decodeConsoleCatalog(raw,{kind="go"}={}) {
  const spec=object(raw);
  if(spec?.object!=="list"||!Array.isArray(spec.data)||!spec.data.length||spec.data.length>2000)throw new Error("Invalid Console model list");
  const seen=new Set();
  const models=spec.data.map(entry=>{
    const row=object(entry);
    if(!row||typeof row.id!=="string"||!row.id.trim()||row.id.length>256||seen.has(row.id))throw new Error("Malformed or duplicate Console model identity");
    seen.add(row.id);
    const go=object(row.go), monthlyUsage=allowance(go?.monthly_usage);
    /** @type {ConsoleModel} */
    const model={id:row.id,name:typeof row.name==="string"&&row.name?row.name:row.id,type:typeof row.type==="string"?row.type:"unknown"};
    if(object(row.cost))model.cost=row.cost;
    if(monthlyUsage!==undefined)model.monthlyUsage=monthlyUsage;
    if(typeof go?.training==="boolean")model.training=go.training;
    if(typeof go?.zdr==="boolean")model.zdr=go.zdr;
    if(typeof go?.limited_regions==="boolean")model.limitedRegions=go.limited_regions;
    const limit=positive(object(row.limit)?.context);
    if(limit!==undefined)model.contextLimit=limit;
    return model;
  });
  // Public API may temporarily return bare OpenAI-shaped IDs when models.dev
  // enrichment is unavailable. Never call that a fresh economics snapshot.
  if(!models.some(m=>m.type==="chat"&&pricing(m)&&(kind==="zen"||m.monthlyUsage)))throw new Error("Console model list contains no usable chat economics");
  return models.sort((a,b)=>a.id.localeCompare(b.id));
}
/** @param {ConsoleModel} model @param {"5h"|"week"|"month"} window @param {string} [plan] */
export function windowBudget(model,window,plan="go") {
  const amount=model.monthlyUsage?.[plan], fraction=WINDOW_FRACTIONS[window];
  return positive(amount)!==undefined&&positive(fraction)!==undefined?amount*fraction:undefined;
}
/** @param {Term} term @param {Conditions} c */
function selected(term,c) {
  const matches=term.overrides.filter(o=>o.when.test(c));
  return matches.length>1?undefined:{...term.base,...matches[0]?.value};
}
/** @param {Pricing} p @param {Tokens} tokens @param {Conditions} c */
function costAt(p,tokens,c) {
  const input=selected(p.input,c),output=selected(p.output,c);
  if(!input||!output||(tokens.cacheRead>0&&input.read===undefined)||(tokens.cacheWrite>0&&input.write===undefined))return undefined;
  const factor={input:1,read:1,write:1,output:1};
  for(const m of p.multipliers)if(m.when.test(c))for(const key of ["input","read","write","output"])factor[key]*=m.factor[key];
  return nonnegative((tokens.input*input.price*factor.input+tokens.cacheRead*(input.read??0)*factor.read+tokens.cacheWrite*(input.write??0)*factor.write+(tokens.output+(tokens.reasoning??0))*output.price*factor.output)/1e6);
}
/** @param {ConsoleModel} model @param {Tokens} tokens @param {number} [at] @param {{serviceTier?:string,batch?:boolean,referenceAt?:number}} [options] */
export function priceTokens(model,tokens,at,{serviceTier="standard",batch=false,referenceAt=Date.now()}={}) {
  const p=pricing(model);
  if(!p||[tokens.input,tokens.cacheRead,tokens.cacheWrite,tokens.output,tokens.reasoning??0].some(n=>nonnegative(n)===undefined))return undefined;
  const context=tokens.input+tokens.cacheRead+tokens.cacheWrite;
  if(model.contextLimit!==undefined&&context>model.contextLimit)return undefined;
  const date=new Date(at??referenceAt);
  if(!Number.isFinite(date.getTime()))return undefined;
  const regime={context,date:Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),date.getUTCDate()),serviceTier,batch};
  if(at!==undefined)return costAt(p,tokens,{...regime,day:date.getUTCDay(),minute:date.getUTCHours()*60+date.getUTCMinutes()});
  let total=0;
  for(let i=0;i+1<p.boundaries.length;i++){
    const start=p.boundaries[i],end=p.boundaries[i+1];
    const value=costAt(p,tokens,{...regime,day:Math.floor(start/DAY),minute:start%DAY});
    if(value===undefined)return undefined;
    total+=value*(end-start)/WEEK;
  }
  return nonnegative(total);
}
/** @param {ConsoleModel} model */
export function isFree(model) {
  const p=pricing(model);
  return !!p&&[p.input,p.output].every(t=>[t.base,...t.overrides.map(o=>o.value)].every(v=>Object.values(v).every(n=>n===0)));
}
/** @param {ConsoleModel} model */
export function isQuotaExempt(model){return model.monthlyUsage===null&&isFree(model);}
/** @param {ConsoleModel} model */
export function hasUsablePricing(model){return !!pricing(model);}

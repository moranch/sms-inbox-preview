import { isSmsRoute, handleSms } from "./sms-api.js";
const origin = 'https://giema.nxfl.eu.cc/api/store/';
const snapshots = new Map();
let retryAt = 0;

function count(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Bad count');
  return value;
}
function timestamp(value) {
  if (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(value)) throw new Error('Bad time');
  return count(Date.parse(value));
}
function normalize(raw, key) {
  const generated = timestamp(raw.generated_at);
  if (key === 'activity') {
    if (!Array.isArray(raw.items) || raw.items.length > 8) throw new Error('Bad feed');
    return {mode:'live',generated,items:raw.items.map(item=>{
      const total=count(item.total_count),success=count(item.success_count);
      if (success>total) throw new Error('Bad success count');
      return {at:timestamp(item.last_activity_at),total,success};
    })};
  }
  if (raw.window!==key || !Array.isArray(raw.series) || raw.series.length>120) throw new Error('Bad window');
  const total=count(raw.total),all=count(raw.all_time_total),span=count(raw.bucket_seconds);
  let previous=timestamp(raw.start_at);
  const limit=timestamp(raw.end_at);
  if(all<total||!span||previous>=limit)throw new Error('Bad range');
  const series=raw.series.map(row=>{
    const start=timestamp(row.start_at),end=timestamp(row.end_at);
    if(start<previous || end<=start || end>limit)throw new Error('Bad bucket');
    previous=end;
    return {start,end,count:count(row.count)};
  });
  if(series.reduce((sum,r)=>sum+r.count,0)!==total)throw new Error('Bad total');
  return {mode:'live',generated,window:key,all,total,span,series,
    latest:raw.latest_success_at?timestamp(raw.latest_success_at):null};
}
async function readSnapshot(key) {
  const route=key==='activity'?'card-activity':'success-stats?window='+key;
  if(Date.now()<retryAt)throw new Error('Rate limited');
  const response=await fetch(origin+route, {
    redirect:'error', headers:{Accept:'application/json'},
    signal:AbortSignal.timeout(7000),cf:{cacheTtl:30,cacheEverything:true}
  });
  if(response.status===429){
    const delay=Number(response.headers.get('Retry-After'));
    retryAt=Date.now()+Math.max(30,Number.isFinite(delay)&&delay>0?delay:60)*1000;
  }
  if(!response.ok || !response.headers.get('content-type')?.includes('application/json'))throw new Error('Unavailable');
  const text=await response.text();
  if(text.length>262144)throw new Error('Invalid payload');
  return normalize(JSON.parse(text),key);
}
async function load(key) {
  const cached=snapshots.get(key);
  if(cached && cached.until>Date.now())return cached.data;
  // Keep only sanitized values between requests, never a Response or a pending I/O operation.
  const data=await readSnapshot(key);
  snapshots.set(key,{until:Date.now()+30000,data});
  return data;
}
export default {
  async fetch(request,env) {
    const {pathname,searchParams}=new URL(request.url);
    if(isSmsRoute(pathname))return handleSms(request,env);
    if(!['GET','HEAD'].includes(request.method))return new Response(null,{status:405,headers:{Allow:'GET, HEAD'}});
    if(pathname==='/health')return Response.json({ok:true});
    if(pathname!=='/api/activity' && pathname!=='/api/stats'){
      if(!['/','/index.html','/style.css','/activity.js','/inbox.js','/shared.js'].includes(pathname))return new Response('Not found',{status:404});
      return env.ASSETS.fetch(request);
    }
    const window=searchParams.get('window')??'24h';
    if(!['1h','24h','7d'].includes(window))return new Response(null,{status:400});
    const key=pathname==='/api/activity'?'activity':window;
    const options={headers:{'Cache-Control':'no-store','Content-Type':'application/json; charset=utf-8','X-Content-Type-Options':'nosniff'}};
    try {
      const result=await load(key);
      return new Response(request.method==='HEAD'?null:JSON.stringify(result),options);
    } catch {
      return new Response(request.method==='HEAD'?null:'{"mode":"offline"}',{...options,status:503});
    }
  }
};

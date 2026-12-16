const BASE='https://giema.nxfl.eu.cc/api/v1/';
const postRoutes=new Set(['store/start','store/status','store/rotate','rebind/lookup','rebind/start','rebind/status']);
const mutations=new Set(['store/start','store/rotate','rebind/start']);
const boolFields=['consumed','terminal','canCancel','canChange','waitingCancellation','resumed','attemptsExhausted','expired','usable','expiry_known'];
const numberFields=['attempt','maxAttempts','attemptCount','remainingAttempts','switchInSeconds','pollAfter','expires_at','orderId','remaining','waitSeconds','country'];
const textFields=['session','phoneNumber','phone','code','status','channel'];
const configCache=new Map();
const headers={'Cache-Control':'no-store','Content-Type':'application/json; charset=utf-8','X-Content-Type-Options':'nosniff'};
const json=(data,status=200,retry=0)=>Response.json(data,{status,headers:{...headers,...(retry?{'Retry-After':String(retry)}:{})}});
function assert(valid,message){if(!valid)throw new Error(message)}
export function validatePayload(route,body){
  assert(body&&typeof body==='object'&&!Array.isArray(body),'JSON 请求无效');
  const allowed=new Set(['card']);
  if(route!=='rebind/lookup')allowed.add('session');
  if(route.startsWith('store/')){allowed.add('channel');allowed.add('expectedAttempt');allowed.add('country');}
  if(route==='rebind/start')allowed.add('phone');
  assert(Object.keys(body).every(k=>allowed.has(k)),'请求包含不支持的参数');
  assert(typeof body.card==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(body.card),'卡密格式无效，请填写 1–64 位字母、数字、下划线或横线');
  if(body.session!=null)assert(typeof body.session==='string'&&body.session.length<=128&&!/[\x00-\x1f\x7f]/.test(body.session),'接码会话格式无效');
  if(body.expectedAttempt!=null)assert(Number.isInteger(body.expectedAttempt)&&body.expectedAttempt>=1&&body.expectedAttempt<=100001,'取号次数格式无效');
  if(route==='store/rotate')assert(body.expectedAttempt!=null,'换号前请先恢复最新状态');
  assert(body.channel==null||['channel1','channel2'].includes(body.channel),'接码渠道无效');
  if(body.country!=null)assert(Number.isInteger(body.country)&&[187,16].includes(body.country)&&body.channel!=='channel1','号码国家无效，请选择渠道二的美国或英国');
  if(route==='rebind/start')assert(typeof body.phone==='string'&&/^\+?[0-9]{5,20}$/.test(body.phone),'请输入包含国家区号的历史手机号');
  return body;
}
function cleanConfig(raw){
  assert(Array.isArray(raw?.channels),'invalid config');
  const channels=raw.channels.filter(c=>c&&['channel1','channel2'].includes(c.id)).map(c=>{
    const channel={id:c.id,name:String(c.name||c.id).slice(0,60),enabled:c.enabled===true};
    if(c.id==='channel2'){
      channel.countries=(Array.isArray(c.countries)?c.countries:[{id:187,name:'美国'}])
        .filter(country=>country&&[187,16].includes(country.id))
        .map(country=>({id:country.id,name:String(country.name||country.id).slice(0,60)}));
      channel.default_country=channel.countries.some(country=>country.id===c.default_country)?c.default_country:channel.countries[0]?.id??187;
    }
    return channel;
  });
  assert(channels.length&&Number.isFinite(raw.poll_seconds)&&raw.poll_seconds>0&&raw.poll_seconds<=86400,'invalid interval');
  return {configured:true,channels,poll_seconds:Math.max(2,raw.poll_seconds),
    rotate_seconds:Math.max(0,raw.rotate_seconds||0),maintenance:raw.maintenance===true,
    max_attempts:raw.max_attempts??null,default_channel:raw.default_channel||'channel1'};
}
export function cleanResult(route,raw){
  assert(raw&&typeof raw==='object'&&!Array.isArray(raw),'invalid response');
  if(route==='rebind/lookup'){
    assert(Array.isArray(raw.phones)&&raw.phones.length<=10,'invalid phones');
    return {phones:raw.phones.filter(r=>r&&typeof r==='object').map(r=>Object.fromEntries(
      ['phone','expires_at','expiry_known','expired','usable','reason'].filter(k=>k in r&&['string','number','boolean'].includes(typeof r[k])||k in r&&r[k]===null).map(k=>[k,typeof r[k]==='string'?r[k].slice(0,512):r[k]])
    )),secondary_sms_supported:raw.secondary_sms_supported===true};
  }
  const result={};
  for(const k of boolFields)if(typeof raw[k]==='boolean')result[k]=raw[k];
  for(const k of numberFields)if(k in raw&&(raw[k]===null||Number.isSafeInteger(raw[k])&&raw[k]>=0))result[k]=raw[k];
  for(const k of textFields)if(['string','number'].includes(typeof raw[k]))result[k]=String(raw[k]).slice(0,k==='code'?4096:256);
  assert(['status','phone','phoneNumber','session','waitingCancellation'].some(k=>k in result),'empty state');
  return result;
}
function delay(response){
  const value=response.headers.get('Retry-After')||'';
  if(/^\d+$/.test(value))return Math.max(1,Number(value.slice(0,8)));
  return Math.max(1,Math.ceil((Date.parse(value)-Date.now())/1000)||5);
}
function detail(raw,key,body){
  let text=typeof raw?.detail==='string'?raw.detail.slice(0,1000):'请求参数或接码状态无效，请核对后重试';
  for(const value of [key,body?.card,body?.session])if(value)text=text.split(value).join('[已隐藏]');
  return text.replace(/sk_live_[A-Za-z0-9_-]+/g,'[已隐藏]');
}
export function isSmsRoute(path){return path==='/api/sms/config'||path.startsWith('/api/sms/')&&postRoutes.has(path.slice(9))}
export async function handleSms(request,env){
  const path=new URL(request.url).pathname;
  const config=path==='/api/sms/config';
  const route=config?'store/config':path.slice('/api/sms/'.length);
  if(!config&&!postRoutes.has(route))return json({detail:'接口不存在'},404);
  if(request.method!==(config?'GET':'POST'))return json({detail:'请求方法无效'},405);
  let body;
  if(!config){
    const origin=request.headers.get('Origin');
    if(origin&&origin!==new URL(request.url).origin||request.headers.get('X-SMS-Client')!=='1')return json({detail:'请求来源无效'},403);
    if(request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()!=='application/json')return json({detail:'请使用 JSON 请求'},415);
    const length=Number(request.headers.get('Content-Length')||0);
    if(length>8192)return json({detail:'请求内容过长'},413);
    try{
      const text=await request.text();
      if(new TextEncoder().encode(text).length>8192)return json({detail:'请求内容过长'},413);
      body=validatePayload(route,JSON.parse(text));
    }catch(error){return json({detail:error instanceof SyntaxError?'JSON 请求无效':error.message},422);}
  }
  const key=env.GIEMA_API_KEY?.trim();
  if(!key)return json({detail:'服务端尚未配置 GIEMA_API_KEY'},503);
  const cached=configCache.get(key);
  if(config&&cached&&cached.until>Date.now())return json(cached.data);
  try{
    const response=await fetch(BASE+route,{
      method:config?'GET':'POST',redirect:'error',signal:AbortSignal.timeout(20000),
      headers:{Authorization:'Bearer '+key,Accept:'application/json','Content-Type':'application/json'},
      ...(config?{}:{body:JSON.stringify(body)})
    });
    const text=await response.text();
    if(text.length>262144)throw new Error('oversized response');
    let raw;try{raw=JSON.parse(text)}catch{raw={}};
    if(!response.ok){
      const status=[400,401,403,404,409,422,429,502,503,504].includes(response.status)?response.status:502;
      return json({detail:detail(raw,key,body),uncertain:mutations.has(route)&&status>=500},status,status===429?delay(response):0);
    }
    const data=config?cleanConfig(raw):cleanResult(route,raw);
    if(config){configCache.clear();configCache.set(key,{data,until:Date.now()+30000});}
    return json(data);
  }catch{
    return json({detail:'响应结果尚未确认，请先恢复/查询原任务，勿重复取号',uncertain:mutations.has(route)},504,5);
  }
}

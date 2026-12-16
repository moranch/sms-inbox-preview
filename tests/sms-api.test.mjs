import test from 'node:test';
import assert from 'node:assert/strict';
import {handleSms,isSmsRoute} from '../sms-api.js';
const env={GIEMA_API_KEY:'private_test_key'};
const req=(route,body,extras={})=>new Request('https://inbox.invalid/api/sms/'+route,{
  method:body?'POST':'GET',
  headers:body?{'Content-Type':'application/json','X-SMS-Client':'1',Origin:'https://inbox.invalid',...extras}:{},
  ...(body?{body:JSON.stringify(body)}:{})
});
test('server-side Bearer auth, allowlisted payloads and cleaned responses',async t=>{
  let outgoing;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    outgoing={url,options};
    return Response.json({session:'s'.repeat(32),status:'active',phoneNumber:'12025550148',attempt:1,secret:env.GIEMA_API_KEY});
  });
  assert(isSmsRoute('/api/sms/store/start'));
  const response=await handleSms(req('store/start',{card:'TEST_CARD',channel:'channel1'}),env);
  assert.equal(response.status,200);
  const state=await response.json();
  assert.equal(state.phoneNumber,'12025550148');
  assert(!JSON.stringify(state).includes(env.GIEMA_API_KEY));
  assert.equal(outgoing.options.headers.Authorization,'Bearer '+env.GIEMA_API_KEY);
  assert.equal(outgoing.options.redirect,'error');
  assert.deepEqual(JSON.parse(outgoing.options.body),{card:'TEST_CARD',channel:'channel1'});
  assert.equal(response.headers.get('Cache-Control'),'no-store');
});
test('latest attempt, hostile origins, missing credentials and invalid phones',async t=>{
  let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;throw Error('not allowed')});
  assert.equal((await handleSms(req('store/rotate',{card:'TEST_CARD'}),env)).status,422);
  assert.equal((await handleSms(req('store/start',{card:'TEST_CARD'},{Origin:'https://other.invalid'}),env)).status,403);
  assert.equal((await handleSms(req('rebind/start',{card:'TEST_CARD',phone:'bad'}),env)).status,422);
  assert.equal((await handleSms(req('store/start',{card:'TEST_CARD',url:'https://other.invalid'}),env)).status,422);
  assert.equal((await handleSms(req('store/start',{card:'TEST_CARD'}),{})).status,503);
  assert.equal(calls,0);
});
test('uncertain mutation times out exactly once',async t=>{
  let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;throw Error(env.GIEMA_API_KEY)});
  const response=await handleSms(req('store/start',{card:'TEST_CARD'}),env);
  assert.equal(response.status,504);
  const state=await response.json();assert(state.uncertain);
  assert(!JSON.stringify(state).includes(env.GIEMA_API_KEY));assert.equal(calls,1);
});
test('upstream error codes and Retry-After are preserved without leaking secrets',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json({detail:'TEST_CARD '+env.GIEMA_API_KEY},{status:429,headers:{'Retry-After':'15'}}));
  const response=await handleSms(req('store/status',{card:'TEST_CARD'}),env);
  assert.equal(response.status,429);assert.equal(response.headers.get('Retry-After'),'15');
  const state=await response.json();assert(!state.detail.includes('TEST_CARD'));assert(!state.detail.includes(env.GIEMA_API_KEY));
});
test('config, lookup and secondary SMS preserve authoritative state',async t=>{
  const replies=[
    {poll_seconds:5,max_attempts:0,maintenance:false,channels:[{id:'channel1',enabled:true},{id:'channel2',enabled:false}]},
    {phones:[{phone:'12025550148',expires_at:null,expiry_known:false,secret:'drop'}],secondary_sms_supported:true},
    {session:'s'.repeat(32),status:'wait',terminal:false,consumed:false,pollAfter:2},
    {status:'ok',code:'987654',terminal:true,consumed:true}
  ];
  t.mock.method(globalThis,'fetch',async()=>Response.json(replies.shift()));
  const config=await (await handleSms(req('config'),env)).json();assert(config.configured);assert.equal(config.poll_seconds,5);assert(!config.channels[1].enabled);
  const list=await (await handleSms(req('rebind/lookup',{card:'TEST_CARD'}),env)).json();assert.equal(list.phones[0].expires_at,null);assert(!list.phones[0].secret);
  const started=await (await handleSms(req('rebind/start',{card:'NEW_CARD',phone:'+12025550148'}),env)).json();assert.equal(started.terminal,false);
  const finished=await (await handleSms(req('rebind/status',{card:'NEW_CARD',session:'s'.repeat(32)}),env)).json();assert.equal(finished.code,'987654');assert(finished.consumed);
});

test('country options and actual order country are preserved without accepting invalid countries',async t=>{
  let outgoing;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    outgoing=options;
    return Response.json(url.endsWith('config')?{poll_seconds:5,channels:[{id:'channel2',enabled:true,default_country:16,countries:[{id:187,name:'美国'},{id:16,name:'英国'},{id:999,name:'unsupported'}]}]}:
      {status:'active',phone:'447700900123',country:16,channel:'channel2'});
  });
  const config=await (await handleSms(req('config'),{GIEMA_API_KEY:'country_test_key'})).json();
  assert.deepEqual(config.channels[0].countries.map(c=>c.id),[187,16]);
  assert.equal(config.channels[0].default_country,16);
  const response=await handleSms(req('store/start',{card:'TEST_CARD',channel:'channel2',country:16}),env);
  assert.equal((await response.json()).country,16);
  assert.equal(JSON.parse(outgoing.body).country,16);
  for(const body of [{card:'TEST_CARD',country:'16'},{card:'TEST_CARD',country:999},{card:'TEST_CARD',channel:'channel1',country:16}])
    assert.equal((await handleSms(req('store/start',body),env)).status,422);
});

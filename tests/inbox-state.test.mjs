import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {webcrypto} from 'node:crypto';

function sandbox() {
  const elements=new Map();
  const element=id=>{
    if(!elements.has(id))elements.set(id,{
      value:'',disabled:false,readOnly:false,type:'password',hidden:false,open:false,children:[],
      querySelector:()=>({setAttribute(){}}),setAttribute(){},addEventListener(){},
      append(...children){this.children.push(...children)},replaceChildren(...children){this.children=children},
      showModal(){this.open=true},close(){this.open=false},focus(){},
    });
    return elements.get(id);
  };
  const context=vm.createContext({
    $:element,all:()=>[],read:()=>null,save(){},tr:zh=>zh,
    crypto:webcrypto,TextEncoder,window:{addEventListener(){}},
    document:{hidden:false,addEventListener(){},createElement:()=>element('created-'+elements.size)},setInterval(){},setTimeout(){},clearTimeout(){},
    lang:'zh',
  });
  const src=readFileSync(new URL('../inbox.js',import.meta.url),'utf8')
    .replace(/renderLanguage\(lang\);\s*configure\(\);\s*setInterval\(updateControls,1000\);?\s*$/,'');
  vm.runInContext(src,context);
  vm.runInContext(`config={configured:true,poll_seconds:5,rotate_seconds:0,channels:[{id:'channel1',enabled:true}]};
    drawTask=()=>{};schedule=()=>{};`,context);
  return {run:code=>vm.runInContext(code,context),element};
}

test('ambiguous successful HTTP status does not terminate polling without a code or accounting state',()=>{
  const {run}=sandbox();
  for(const status of ['ok','complete','completed']){
    assert.equal(run(`task={status:'${status}'};done()`),false);
  }
  assert.equal(run(`task={status:'ok',code:'123456'};done()`),true);
  assert.equal(run(`task={terminal:true};done()`),true);
  assert.equal(run(`task={consumed:true};done()`),true);
});

test('an uncertain replacement cannot be submitted again before status recovery',()=>{
  const {run,element}=sandbox();
  run(`task={status:'replace_ready',uncertain:true,canChange:true,attempt:2};updateControls()`);
  assert.equal(element('get-number').disabled,true);
  assert.equal(element('rotate').disabled,true);
  assert.equal(element('recover').disabled,false);
  run(`task.uncertain=false;updateControls()`);
  assert.equal(element('get-number').disabled,false);
});

test('cancellation processing disables further rotations and stale phone display',async()=>{
  const {run,element}=sandbox();
  run(`task={session:'s'.repeat(32),phoneNumber:'12025550148',phone:'12025550148',status:'active',canChange:true,attempt:1};`);
  await run(`acceptState({waitingCancellation:true,status:'waiting'},'TEST_CARD','store')`);
  assert.equal(run('task.phoneNumber'),null);
  assert.equal(run('task.phone'),null);
  run('updateControls()');
  assert.equal(element('rotate').disabled,true);
  await run(`acceptState({status:'active',phoneNumber:'12025550149',attempt:2,canChange:true},'TEST_CARD','store')`);
  assert.equal(run('task.waitingCancellation'),false);
  assert.equal(run('task.phoneNumber'),'12025550149');
  assert.equal(run('task.attempt'),2);
});

test('background status polls keep the waiting label and action availability stable',()=>{
  const {run,element}=sandbox();
  run(`task={card:'TEST_CARD',status:'active',phone:'12025550148',canChange:true,attempt:1};updateControls()`);
  const before={
    text:element('get-number').textContent,
    startDisabled:element('get-number').disabled,
    recoverDisabled:element('recover').disabled,
    rotateDisabled:element('rotate').disabled,
    lookupDisabled:element('lookup').disabled,
  };
  run(`busy=true;backgroundQuery=true;currentAction='status';updateControls()`);
  assert.deepEqual({
    text:element('get-number').textContent,
    startDisabled:element('get-number').disabled,
    recoverDisabled:element('recover').disabled,
    rotateDisabled:element('rotate').disabled,
    lookupDisabled:element('lookup').disabled,
  },before);
  assert.equal(before.text,'等待短信');
  run(`backgroundQuery=false;currentAction='rotate';updateControls()`);
  assert.equal(element('get-number').textContent,'正在换号…');
  assert.equal(element('rotate').disabled,true);
});

test('a requested switch waits for the current poll and uses the newly returned attempt',async()=>{
  const {run}=sandbox();
  run(`task={card:'TEST_CARD',session:'s'.repeat(32),status:'active',phone:'12025550148',canChange:true,attempt:1};
    reference=async()=>null;
    var calls=[],releaseStatus;
    var statusGate=new Promise(resolve=>{releaseStatus=resolve});
    request=async(route,payload)=>{
      calls.push({route,payload});
      if(calls.length===1)return statusGate;
      return {status:'active',phone:'12025550149',canChange:true,attempt:3};
    };`);
  const polling=run(`run('status',{},true)`);
  await run('Promise.resolve()');
  assert.equal(run('calls.length'),1);
  await run(`run('rotate',{expectedAttempt:1,channel:'channel1'})`);
  assert.equal(run('calls.length'),1);
  run(`releaseStatus({status:'active',phone:'12025550148',canChange:true,attempt:2})`);
  await polling;
  assert.equal(run('calls.length'),2);
  assert.equal(run('calls[1].route'),'store/rotate');
  assert.equal(run('calls[1].payload.expectedAttempt'),2);
  assert.equal(run('task.phoneNumber'),'12025550149');
  assert.equal(run('busy'),false);
  assert.equal(run('backgroundQuery'),false);
});

test('number requests require confirmation and cancellation sends nothing',async()=>{
  const {run,element}=sandbox();
  element('card').value='TEST_CARD';
  run(`var calls=[];run=async(action,extra)=>calls.push({action,extra});updateControls();askNumber('start')`);
  assert.equal(element('number-confirm').open,true);
  assert.equal(run('calls.length'),0);
  run(`$('number-cancel').onclick()`);
  assert.equal(element('number-confirm').open,false);
  assert.equal(run('calls.length'),0);
  run(`askNumber('start');$('number-accept').onclick()`);
  assert.equal(run('calls.length'),1);
  assert.equal(run('calls[0].action'),'start');
});

test('confirmation rejects changed attempts or hidden pages',()=>{
  const {run,element}=sandbox();element('card').value='TEST_CARD';
  run(`var calls=[];run=async()=>calls.push(true);task={card:'TEST_CARD',channel:'channel1',attempt:1,canChange:true,status:'active'};updateControls();askNumber('rotate');task.attempt=2;$('number-accept').onclick()`);
  assert.equal(run('calls.length'),0);
  run(`updateControls();askNumber('rotate');document.hidden=true;$('number-accept').onclick()`);
  assert.equal(run('calls.length'),0);
});

test('country selection reaches store mutations and remains selected during background status',async()=>{
  const {run,element}=sandbox();element('card').value='TEST_CARD';
  run(`config.channels.push({id:'channel2',enabled:true,countries:[{id:187},{id:16}]});
    selected='channel2';selectedCountry=16;selectionTouched=true;var calls=[];
    request=async(route,payload)=>{calls.push({route,payload});return {status:'active',channel:'channel2',country:16,phone:'447700900123',attempt:1,canChange:true}};`);
  await run(`run('start')`);
  assert.equal(run('calls[0].payload.country'),16);
  run(`selectedCountry=187`);
  await run(`acceptState({status:'active',channel:'channel2',country:16,phone:'447700900123'},'TEST_CARD','store')`);
  assert.equal(run('selectedCountry'),187);
  assert.equal(run('task.country'),16);
});

test('repeat SMS stays available after a store task and never uses its card or session',async()=>{
  const {run,element}=sandbox();
  run(`task={card:'TEST_CARD',session:'store_session',phone:'12025550148',status:'ok',code:'111111',consumed:true};
    var calls=[];request=async(route,payload)=>{calls.push({route,payload});return {session:'repeat_session',status:'wait',phone:'12025550148',terminal:false}};
    drawRepeat=()=>{};updateControls()`);
  assert.equal(element('rebind').disabled,false);
  element('repeat-phone').value='+12025550148';element('repeat-card').value='NEW_CARD';
  await run(`runRepeat('start')`);
  assert.equal(run('calls[0].route'),'rebind/start');
  assert.equal(run('calls[0].payload.card'),'NEW_CARD');
  assert.equal(run('calls[0].payload.session'),undefined);
  assert.equal(run('task.card'),'TEST_CARD');
  assert.equal(run('task.code'),'111111');
  assert.equal(run('repeatTask.card'),'NEW_CARD');
});

test('uncertain repeat creation is recovered with status and cannot start again',async()=>{
  const {run,element}=sandbox();
  element('repeat-phone').value='+12025550148';element('repeat-card').value='NEW_CARD';
  run(`var calls=[];drawRepeat=()=>{};request=async(route,payload)=>{
    calls.push({route,payload});if(calls.length===1)throw Object.assign(Error('Timeout'),{uncertain:true});
    return {session:'repeat_session',status:'wait',phone:'12025550148',terminal:false};};`);
  await run(`runRepeat('start')`);await run(`runRepeat('start')`);
  assert.equal(run('calls.length'),1);
  await run(`runRepeat('status')`);
  assert.equal(run('calls[1].route'),'rebind/status');
  assert.equal(run('repeatTask.uncertain'),false);
  assert.equal(run('repeatRef.session'),'repeat_session');
});

test('an unresolved repeat reference blocks a different card after refresh',async()=>{
  const {run,element}=sandbox();
  element('repeat-phone').value='+12025550148';element('repeat-card').value='DIFFERENT_CARD';
  run(`repeatRef={hash:'previous_card_hash'};var calls=[];request=async(...args)=>calls.push(args);updateRepeatControls()`);
  assert.equal(element('repeat-start').disabled,true);
  await run(`runRepeat('start')`);await run(`runRepeat('status')`);
  assert.equal(run('calls.length'),0);
});

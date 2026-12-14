import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {webcrypto} from 'node:crypto';

function sandbox() {
  const elements=new Map();
  const element=id=>{
    if(!elements.has(id))elements.set(id,{
      value:'',disabled:false,readOnly:false,type:'password',hidden:false,
      querySelector:()=>({setAttribute(){}}),setAttribute(){},addEventListener(){},
    });
    return elements.get(id);
  };
  const context=vm.createContext({
    $:element,all:()=>[],read:()=>null,save(){},tr:zh=>zh,
    crypto:webcrypto,TextEncoder,window:{addEventListener(){}},
    document:{addEventListener(){}},setInterval(){},setTimeout(){},clearTimeout(){},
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

'use strict';
const cardInput=$('card'), revealCard=$('reveal-card');
let config=null,selected='channel1',task=null,busy=false,timer=null,failures=0;
let backgroundQuery=false,currentAction=null,pendingAction=null,lastTaskView=null;
let recoverRef=read('sms-session',null),nextActionAt=0;
const terminalStates=new Set(['expired','failed','cancelled','canceled','used']);
const txt=(tag,text,cls='')=>{const el=document.createElement(tag);el.textContent=text;if(cls)el.className=cls;return el};
function setError(message){$('sms-error').textContent=message||'';$('sms-error').hidden=!message;}
function inputCard(){
  const card=cardInput.value.trim();
  if(!/^[A-Za-z0-9_-]{1,64}$/.test(card))throw new Error(tr('请输入有效短效卡密（1–64 位字母、数字、下划线或横线）','Enter a valid short-term card (1–64 letters, digits, _ or -).'));
  return card;
}
async function fingerprint(card){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(card)))).map(b=>b.toString(16).padStart(2,'0')).join('')}
async function reference(card){
  return recoverRef?.hash===await fingerprint(card)?recoverRef:null;
}
function configured(){return !!config?.configured;}
function done(){return !!task&&(Boolean(task.code)||task.terminal===true||terminalStates.has(task.status)||task.consumed===true)}
function interval(){return Math.max(2,Number(task?.pollAfter)||Number(config?.poll_seconds)||5)}
function updateControls(){
  const visibleBusy=busy&&!backgroundQuery;
  const empty=!cardInput.value;
  const locked=!!task;
  if(empty)cardInput.type='password';
  $('clear-card').hidden=empty||locked;
  cardInput.readOnly=locked;
  const visible=cardInput.type==='text';
  revealCard.disabled=empty;
  revealCard.setAttribute('aria-pressed',String(visible));
  revealCard.title=visible?tr('隐藏卡密','Hide card'):tr('显示卡密','Show card');
  revealCard.setAttribute('aria-label',revealCard.title);
  revealCard.querySelector('use').setAttribute('href',visible?'#i-eye-off':'#i-eye');
  const selectedEnabled=config?.channels?.some(c=>c.id===selected&&c.enabled);
  $('get-number').disabled=visibleBusy||Date.now()<nextActionAt||!configured()||config?.maintenance||!selectedEnabled||
    task?.uncertain||task?.waitingCancellation||
    (!!task&&!['replace_ready','retryable'].includes(task.status));
  const mainLabel=visibleBusy&&currentAction==='start'?tr('正在取号…','Getting number…'):
    visibleBusy&&currentAction==='rotate'?tr('正在换号…','Switching…'):
    task?.code?tr('已收到验证码','Code received'):
    done()?tr('任务已结束','Task ended'):
    Date.now()<nextActionAt?tr('请等待 ','Wait ')+Math.ceil((nextActionAt-Date.now())/1000)+'s':
    task?.uncertain?tr('请恢复查询','Recover status'):
    task?.waitingCancellation?tr('等待换号','Switch pending'):
    task?.status==='replace_ready'?tr('继续取号','Continue'):
    task&&!['retryable'].includes(task.status)?tr('等待短信','Waiting for SMS'):
    tr('获取新号码','Get number');
  if($('get-number').textContent!==mainLabel)$('get-number').textContent=mainLabel;
  $('recover').disabled=visibleBusy||!configured()||Date.now()<nextActionAt;
  $('lookup').disabled=visibleBusy||!configured()||Date.now()<nextActionAt;
  $('rebind').disabled=visibleBusy||!configured()||Date.now()<nextActionAt||!!task;
  all('#channels button').forEach(btn=>{
    btn.disabled=visibleBusy||!config.channels.find(c=>c.id===btn.dataset.channel)?.enabled||config.maintenance;
    btn.setAttribute('aria-pressed',String(btn.dataset.channel===selected));
  });
  if($('rotate')){
    const wait=Math.max(0,Math.ceil(((task?.switchUntil||0)-Date.now())/1000));
    $('rotate').disabled=visibleBusy||wait>0||Date.now()<nextActionAt||task?.uncertain||task?.waitingCancellation||
      task?.status==='replace_ready'||task?.canChange!==true||task?.attemptsExhausted===true||!Number.isInteger(task?.attempt);
    $('rotate').textContent=tr('更换号码','Switch number')+(wait?' ('+wait+'s)':'');
  }
}
function drawChannels(){
  $('channels').replaceChildren();
  for(const channel of config?.channels||[]){
    const btn=txt('button',channel.name);
    btn.type='button';btn.dataset.channel=channel.id;
    if(!channel.enabled)btn.append(txt('small',tr('不可用','Unavailable')));
    btn.onclick=()=>{selected=channel.id;updateControls()};
    $('channels').append(btn);
  }
  updateControls();
}
async function request(route,body){
  const method=body?'POST':'GET';
  let response;
  try{
    response=await fetch('/api/sms/'+route,{
      method,credentials:'same-origin',cache:'no-store',redirect:'error',
      signal:AbortSignal.timeout(28000),
      headers:{Accept:'application/json',...(body?{'Content-Type':'application/json','X-SMS-Client':'1'}:{})},
      ...(body?{body:JSON.stringify(body)}:{})
    });
  }catch{
    throw Object.assign(new Error(tr('连接中断，请恢复/查询原任务，勿重复取号','Connection interrupted. Recover the existing task before requesting again.')),{uncertain:true});
  }
  let data;try{data=await response.json()}catch{data={};}
  if(!response.ok){
    const retry=Number(response.headers.get('Retry-After'))||0;
    nextActionAt=Math.max(nextActionAt,Date.now()+retry*1000);
    throw Object.assign(new Error(data.detail||tr('服务返回异常，请稍后恢复查询','Service error. Recover later.')),{status:response.status,retry,uncertain:data.uncertain});
  }
  return data;
}
async function configure(){
  $('service-state').textContent=tr('正在连接服务…','Connecting…');
  try{
    config=await request('config');
    if(!Array.isArray(config.channels))throw new Error('Invalid config');
    selected=recoverRef?.channel||config.default_channel||'channel1';
    $('service-state').textContent=config.maintenance?tr('服务维护中','Maintenance'):tr('服务已连接','Connected');
    $('service-state').classList.toggle('connected',!config.maintenance);
    drawChannels();
  }catch(error){
    config=null;
    $('service-state').textContent=tr('连接失败','Offline');
    $('service-state').classList.remove('connected');
    setError(error.message);
    updateControls();
  }
}
function clearPoll(){clearTimeout(timer);timer=null;}
function schedule(){
  clearPoll();
  if(task&&!done()&&!['replace_ready','retryable'].includes(task.status)){
    timer=setTimeout(()=>run('status',{},true),Math.max(interval()*1000,nextActionAt-Date.now())+100);
  }
}
function drawTask(){
  const signature=JSON.stringify([lang,!!recoverRef,task&&[
    task.status,task.code,task.terminal,task.consumed,task.uncertain,task.waitingCancellation,
    task.phoneNumber||task.phone,task.channel,task.attempt,task.remainingAttempts,task.mode,task.canChange
  ]]);
  if(lastTaskView===signature){updateControls();return;}
  lastTaskView=signature;
  const result=$('sms-result');result.replaceChildren();
  if(!task){
    result.append(txt('p',recoverRef?tr('已保留会话。填写原卡密后点击“恢复 / 查询”。','Enter the original card to recover the saved session.'):
      tr('填写卡密后获取新号码，已有任务请先恢复查询。','Enter your card. Recover first if you already have a task.'),'result-placeholder'));
    return;
  }
  const state=task.waitingCancellation?tr('旧号码处理中，请继续等待','Previous number is still processing'):
    task.code?tr('已收到验证码','Code received'):task.terminal?tr('任务已结束','Task ended'):
    task.status==='replace_ready'?tr('可继续取号','Ready to request replacement'):
    task.status==='retryable'?tr('状态已恢复，可重试原卡密','Session recovered; retry this card'):
    task.uncertain?tr('结果待确认，请恢复查询','Awaiting confirmation; recover status'):
    task.phone||task.phoneNumber?tr('等待短信','Waiting for SMS'):tr('正在分配号码','Assigning a number');
  result.append(txt('div',state,'sms-state'));
  const rawPhone=task.phoneNumber||task.phone;
  const phone=/^[0-9]{5,20}$/.test(rawPhone||'')?'+'+rawPhone:rawPhone;
  if(phone){
    const row=document.createElement('div');row.className='sms-line';
    const value=txt('strong',phone,'sms-phone');value.dir='ltr';
    const copy=txt('button',tr('复制号码','Copy number'),'sms-copy');
    copy.type='button';copy.onclick=()=>copyText(phone,copy);
    row.append(value,copy);result.append(row);
  }
  if(task.code){
    const row=document.createElement('div');row.className='sms-line';
    const value=txt('strong',task.code,'sms-code');value.dir='ltr';
    const copy=txt('button',tr('复制验证码','Copy code'),'sms-copy');copy.type='button';copy.onclick=()=>copyText(task.code,copy);
    row.append(value,copy);result.append(row);
  }
  const meta=[];
  if(task.channel)meta.push(task.channel==='channel2'?tr('渠道二','Channel 2'):tr('渠道一','Channel 1'));
  if(task.attempt!=null)meta.push(tr('第 '+task.attempt+' 次出号','Attempt '+task.attempt));
  if(task.remainingAttempts!=null)meta.push(tr('剩余 '+task.remainingAttempts+' 次','Remaining '+task.remainingAttempts));
  if(meta.length)result.append(txt('p',meta.join(' · '),'sms-meta'));
  const actions=document.createElement('div');actions.className='sms-result-actions';
  if(!done()&&task.mode==='store'&&task.canChange===true){
    const rotate=txt('button',tr('更换号码','Switch number'),'sms-copy');rotate.type='button';rotate.id='rotate';
    rotate.onclick=()=>run('rotate',{expectedAttempt:task.attempt,channel:selected});
    actions.append(rotate);
  }
  if(done()){
    const reset=txt('button',tr('使用另一张卡密','Use another card'),'sms-copy');reset.type='button';
    reset.onclick=()=>{
      clearPoll();task=null;recoverRef=null;save('sms-session',null);
      cardInput.value='';setError('');drawTask();updateControls();cardInput.focus();
    };actions.append(reset);
  }
  result.append(actions);
  if(task.mode==='rebind')result.append(txt('p',tr('关闭页面不代表取消任务或退款。','Closing the page does not cancel the task or issue a refund.'),'sms-meta'));
  updateControls();
}
async function copyText(value,button){
  try{await navigator.clipboard.writeText(value);toast(tr('已复制','Copied'));}
  catch{
    const field=document.createElement('input');field.readOnly=true;field.value=value;
    showModal(tr('选中并复制','Select and copy'),field);field.select();
  }
}
async function acceptState(data,card,mode){
  const previous=task||{};
  task={...previous,...data,card,mode,uncertain:false};
  if(!data.code&&(data.waitingCancellation===true||data.status==='replace_ready')){
    task.phone=null;task.phoneNumber=null;task.code='';
  }
  if((data.phoneNumber||data.phone)&&data.status==null&&!data.waitingCancellation){task.status='active';task.waitingCancellation=false;}
  if((data.phoneNumber||data.phone)&&!data.waitingCancellation&&data.status!=='replace_ready'){
    task.waitingCancellation=false;
    task.phoneNumber=data.phoneNumber||data.phone;
    task.phone=task.phoneNumber;
  }
  if(data.switchInSeconds!=null)task.switchUntil=Date.now()+data.switchInSeconds*1000;
  else if(!previous.switchUntil)task.switchUntil=Date.now()+Number(config?.rotate_seconds||0)*1000;
  if(data.channel&&!task.waitingCancellation&&task.status!=='replace_ready')selected=data.channel;
  if(task.session||task.attempt){
    recoverRef={hash:await fingerprint(card),session:task.session,attempt:task.attempt,channel:task.channel||selected,mode};
    save('sms-session',recoverRef);
  }
  failures=0;setError('');drawTask();schedule();
}
async function run(action,extra={},automatic=false){
  if(busy){
    if(!automatic&&backgroundQuery){
      pendingAction=()=>run(action,action==='rotate'?{...extra,expectedAttempt:task?.attempt}:extra);
    }
    return;
  }
  if(Date.now()<nextActionAt)return;
  if(action==='rotate'&&(done()||task?.uncertain||task?.waitingCancellation||task?.status==='replace_ready'||task?.canChange!==true))return;
  let card;try{card=task?.card||inputCard()}catch(error){setError(error.message);cardInput.focus();return}
  clearPoll();busy=true;backgroundQuery=automatic;currentAction=action;updateControls();
  if(!automatic)setError('');
  const ref=await reference(card);
  const mode=extra.mode||task?.mode||ref?.mode||'store';
  const operation=action==='recover'||action==='status'?'status':action;
  const route=mode==='rebind'?'rebind/'+operation:'store/'+operation;
  const payload={card};
  const session=(task?.mode===mode?task.session:null)||(ref?.mode===mode?ref.session:null);
  if(session)payload.session=session;
  if(mode==='store'&&(operation==='start'||operation==='rotate'))payload.channel=extra.channel||selected;
  if(operation==='rotate')payload.expectedAttempt=extra.expectedAttempt;
  if(mode==='rebind'&&operation==='start')payload.phone=extra.phone;
  // Lock the original card even if start times out before returning a session.
  if(!task&&operation==='start'){
    task={card,mode,uncertain:true,channel:selected};
    recoverRef={hash:await fingerprint(card),mode,channel:selected};save('sms-session',recoverRef);drawTask();
  }
  try{await acceptState(await request(route,payload),card,mode);}
  catch(error){
    setError(error.message);
    if(operation==='status'&&automatic&&++failures<3&&!([401,403,404,409,422].includes(error.status))){
      schedule();
    }
    if(error.uncertain&&task)task.uncertain=true;
    if(operation==='start'&&error.status&&error.status<500&&!error.uncertain){
      if(!task?.session){task=null;recoverRef=null;save('sms-session',null);}
    }
    if(operation==='status'&&error.status===409&&task?.mode==='store'&&!task.session){
      task.status='retryable';
    }
    drawTask();
  }finally{
    busy=false;backgroundQuery=false;currentAction=null;updateControls();
    const pending=pendingAction;pendingAction=null;
    if(pending)await pending();
  }
}
async function lookup(){
  if(busy){if(backgroundQuery)pendingAction=lookup;return;}
  let card;try{card=inputCard()}catch(error){setError(error.message);return}
  clearPoll();busy=true;currentAction='lookup';updateControls();setError('');
  try{
    const data=await request('rebind/lookup',{card});
    const box=document.createElement('div');
    box.append(txt('p',tr('只查询最近 10 个历史号码，不创建接码任务。','Up to ten recent numbers. This does not start an SMS task.'),'modal-note'));
    for(const row of data.phones||[]){
      const item=document.createElement('div');item.className='history-item';
      item.append(txt('strong',String(row.phone||'')));
      const expires=typeof row.expires_at==='number'?cnTime(row.expires_at*1000):tr('有效期未知','Expiry unknown');
      item.append(txt('p',tr('到期时间 ','Expires ')+expires,'sms-meta'));
      if(row.reason)item.append(txt('p',String(row.reason),'sms-meta'));
      if(data.secondary_sms_supported&&row.usable===true&&!task){
        const choose=txt('button',tr('二次接码','Use again'),'sms-copy');
        choose.type='button';choose.onclick=()=>rebindDialog(row.phone);item.append(choose);
      }
      box.append(item);
    }
    if(!(data.phones||[]).length)box.append(txt('p',tr('此卡密暂无历史号码','No historical numbers for this card.')));
    showModal(tr('旧号码 / 到期查询','Numbers and expiry'),box);
  }catch(error){setError(error.message);}
  finally{busy=false;currentAction=null;updateControls();schedule();}
}
function rebindDialog(phone=''){
  const form=document.createElement('form');
  const field=(id,label,value,password=false)=>{
    const wrapper=document.createElement('label');
    wrapper.textContent=label;
    const input=document.createElement('input');input.id=id;input.value=value;input.required=true;input.autocomplete='off';
    input.maxLength=password?64:21;input.type=password?'password':'tel';
    wrapper.append(input);form.append(wrapper);return input;
  };
  const phoneField=field('repeat-phone',tr('历史手机号（含国家区号）','Historical phone with country code'),phone);
  const newCard=field('repeat-card',tr('新短效卡密','New short-term card'),'',true);
  form.append(txt('p',tr('每次使用一张新卡。收到本次验证码后核销额度，关闭页面不代表退款。','Use a new card each time. Credit is consumed when the code arrives. Closing the page does not mean a refund.'),'modal-note'));
  const actions=document.createElement('div');actions.className='sms-actions';
  const start=txt('button',tr('开始二次接码','Start again'),'sms-submit');start.type='submit';
  const recover=txt('button',tr('恢复已有任务','Recover task'),'sms-copy');recover.type='button';
  actions.append(start,recover);form.append(actions);
  function submit(restore){
    const number=phoneField.value.trim(),card=newCard.value.trim();
    if(!/^\+?[0-9]{5,20}$/.test(number)||!/^[A-Za-z0-9_-]{1,64}$/.test(card)){
      toast(tr('请填写有效的手机号和新卡密','Enter a valid phone and card.'));return;
    }
    cardInput.value=card;hideModal();
    run(restore?'recover':'start',{mode:'rebind',phone:number});
  }
  form.onsubmit=e=>{e.preventDefault();submit(false)};
  recover.onclick=()=>submit(true);
  showModal(tr('二次接码','Use again'),form);
}
cardInput.addEventListener('input',()=>{setError('');updateControls()});
revealCard.onclick=()=>{
  cardInput.type=cardInput.type==='password'?'text':'password';
  updateControls();
};
$('clear-card').onclick=()=>{cardInput.value='';setError('');updateControls();cardInput.focus()};
$('get-number').onclick=()=>run('start');
cardInput.addEventListener('keydown',e=>{if(e.key==='Enter'&&!$('get-number').disabled){e.preventDefault();run('start')}});
$('recover').onclick=()=>run('recover');
$('lookup').onclick=lookup;
$('rebind').onclick=()=>rebindDialog();
document.addEventListener('visibilitychange',()=>{
  if(document.hidden)cardInput.type='password';
  updateControls();
});
window.addEventListener('pagehide',()=>{clearPoll();cardInput.type='password';});
window.addEventListener('pageshow',()=>{if(task&&!done())schedule();});
function renderLanguage(next){
  lang=next;save('language',lang);translate();
  document.title=tr('短效接码 · GPT 接码','Short-term SMS · GPT SMS');
  cardInput.placeholder=tr('请输入卡密','Enter card');
  $('zh').setAttribute('aria-pressed',String(lang==='zh'));
  $('en').setAttribute('aria-pressed',String(lang==='en'));
  $('recover').textContent=tr('恢复 / 查询','Recover / Status');
  $('lookup').textContent=tr('旧号码 / 到期查询','Numbers / Expiry');
  $('rebind').textContent=tr('二次接码','Use again');
  if(config)$('service-state').textContent=config.maintenance?tr('服务维护中','Maintenance'):tr('服务已连接','Connected');
  drawChannels();drawTask();drawFeed();drawStats();
}
$('zh').onclick=()=>renderLanguage('zh');
$('en').onclick=()=>renderLanguage('en');
$('help').onclick=()=>{
  const box=document.createElement('div');
  for(const note of [
    tr('获取号码后按服务返回的间隔自动查询。收到验证码后停止轮询。','The page polls at the service interval and stops when a code arrives.'),
    tr('请求超时请先恢复原任务，不要重复取号。刷新后填入原卡密再点击恢复 / 查询。','If a request times out, recover the task. After refreshing, enter the original card and select Recover.'),
    tr('换号需等待服务允许。二次接码需历史号码和一张新卡。关闭页面不代表取消任务或退款。','Switch only when allowed. Repeat SMS needs a historical number and a new card. Closing the page does not cancel a task.'),
    tr('图表展示服务方全站统计，与某张卡密的额度无关。','The chart shows provider-wide activity, independent of an individual card.')]){
    box.append(txt('p',note,'modal-note'));
  }
  showModal(tr('使用说明','How it works'),box);
};
renderLanguage(lang);
configure();
setInterval(updateControls,1000);

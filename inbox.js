'use strict';
const cardInput=$('card'), revealCard=$('reveal-card');
let config=null,selected='channel1',task=null,busy=false,timer=null,failures=0;
let backgroundQuery=false,currentAction=null,pendingAction=null,lastTaskView=null;
let recoverRef=read('sms-session',null),nextActionAt=0;
let selectedCountry=187,selectionTouched=false,numberConfirmation=null;
let repeatTask=null,repeatRef=read('sms-repeat-session',null),repeatBusy=false,repeatBackground=false,repeatTimer=null,repeatFailures=0,repeatSignature=null;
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
function done(value=task){return !!value&&(Boolean(value.code)||value.terminal===true||terminalStates.has(value.status)||value.consumed===true)}
function countries(){return config?.channels?.find(c=>c.id==='channel2')?.countries||[{id:187,name:tr('美国','United States')}];}
function countryLabel(value){return value===16?tr('英国 +44','United Kingdom +44'):tr('美国 +1','United States +1');}
function selectionLabel(){return selected==='channel2'?tr('渠道二 · ','Channel 2 · ')+countryLabel(selectedCountry):tr('渠道一','Channel 1');}
function interval(){return Math.max(2,Number(task?.pollAfter)||Number(config?.poll_seconds)||5)}
function updateControls(){
  const visibleBusy=busy&&!backgroundQuery||!!numberConfirmation;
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
  $('rebind').disabled=false;
  all('#channels button').forEach(btn=>{
    btn.disabled=visibleBusy||!config?.channels?.find(c=>c.id===btn.dataset.channel)?.enabled||config?.maintenance;
    btn.setAttribute('aria-pressed',String(btn.dataset.channel===selected));
  });
  $('country-picker').hidden=selected!=='channel2';
  all('#countries button').forEach(btn=>{
    btn.disabled=visibleBusy||config?.maintenance||!configured();
    btn.setAttribute('aria-pressed',String(Number(btn.dataset.country)===selectedCountry));
  });
  if($('rotate')){
    const wait=Math.max(0,Math.ceil(((task?.switchUntil||0)-Date.now())/1000));
    $('rotate').disabled=visibleBusy||wait>0||Date.now()<nextActionAt||task?.uncertain||task?.waitingCancellation||
      task?.status==='replace_ready'||task?.canChange!==true||task?.attemptsExhausted===true||!Number.isInteger(task?.attempt);
    $('rotate').textContent=tr('更换号码','Switch number')+(wait?' ('+wait+'s)':'');
  }
  updateRepeatControls();
}
function drawChannels(){
  $('channels').replaceChildren();
  for(const channel of config?.channels||[]){
    const btn=txt('button',channel.name);
    btn.type='button';btn.dataset.channel=channel.id;
    if(!channel.enabled)btn.append(txt('small',tr('不可用','Unavailable')));
    btn.onclick=()=>{selected=channel.id;selectionTouched=true;updateControls()};
    $('channels').append(btn);
  }
  $('countries').replaceChildren();
  for(const country of countries()){
    const btn=txt('button',countryLabel(country.id));btn.type='button';btn.dataset.country=String(country.id);
    btn.onclick=()=>{selectedCountry=country.id;selectionTouched=true;updateControls()};
    $('countries').append(btn);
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
    const countryConfig=config.channels.find(c=>c.id==='channel2');
    selectedCountry=countries().some(c=>c.id===recoverRef?.country)?recoverRef.country:countryConfig?.default_country||187;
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
    task.phoneNumber||task.phone,task.channel,task.country,task.attempt,task.remainingAttempts,task.mode,task.canChange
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
  if(task.channel==='channel2'&&task.country)meta.push(countryLabel(task.country));
  if(task.attempt!=null)meta.push(tr('第 '+task.attempt+' 次出号','Attempt '+task.attempt));
  if(task.remainingAttempts!=null)meta.push(tr('剩余 '+task.remainingAttempts+' 次','Remaining '+task.remainingAttempts));
  if(meta.length)result.append(txt('p',meta.join(' · '),'sms-meta'));
  const actions=document.createElement('div');actions.className='sms-result-actions';
  if(!done()&&task.mode==='store'&&task.canChange===true){
    const rotate=txt('button',tr('更换号码','Switch number'),'sms-copy');rotate.type='button';rotate.id='rotate';
    rotate.onclick=()=>askNumber('rotate');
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
  if(data.channel&&!selectionTouched&&!task.waitingCancellation&&task.status!=='replace_ready'){
    selected=data.channel;if([187,16].includes(data.country))selectedCountry=data.country;
  }
  if(task.session||task.attempt){
    recoverRef={hash:await fingerprint(card),session:task.session,attempt:task.attempt,channel:task.channel||selected,country:task.country||selectedCountry,mode};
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
  if(mode==='store'&&(operation==='start'||operation==='rotate')&&payload.channel==='channel2')payload.country=extra.country??selectedCountry;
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
      if(data.secondary_sms_supported&&row.usable===true){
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
function numberContext(){
  return JSON.stringify([cardInput.value.trim(),selected,selectedCountry,task?.session,task?.attempt,task?.attemptCount,
    task?.status,task?.phoneNumber||task?.phone,task?.code,task?.canChange,task?.waitingCancellation,task?.consumed,task?.terminal]);
}
function numberNotes(action){
  const lines=[tr('本次选择：','Selected: ')+selectionLabel()+tr('。两条渠道共用本卡额度及取号次数。','. Both channels share this card’s credit and attempts.')];
  const max=task?.maxAttempts??config?.max_attempts;
  const count=task?.attemptCount??task?.attempt;
  if(max===0)lines.push(tr('当前未设置取号次数上限。','No limit is currently set for number requests.'));
  else if(Number.isSafeInteger(max)&&max>0){
    lines.push(tr('每张卡最多申请 '+max+' 次号码，包含首次取号和后续换号。','Each card allows up to '+max+' number requests, including replacements.'));
    if(Number.isSafeInteger(count))lines.push(tr('已出号 '+count+' 次，剩余 '+Math.max(0,max-count)+' 次，最终以服务核验为准。','Issued '+count+' times; '+Math.max(0,max-count)+' remain, subject to server verification.'));
    else lines.push(tr('实际剩余次数将在提交时核验。','Remaining attempts are verified when submitted.'));
  }else lines.push(tr('实际可用次数以服务核验为准。','Available attempts are verified by the service.'));
  if(action==='rotate'&&(selected!==task?.channel||selected==='channel2'&&selectedCountry!==task?.country))
    lines.push(tr('切换渠道或国家时，先处理旧号码；可继续取号后再确认获取，次数不会重置。','Changing channel or country first releases the old number. Confirm again when ready; the attempt count is preserved.'));
  lines.push(tr('收到验证码后会核销接码额度。取消不会提交本次操作。','Credit is consumed when a code arrives. Cancel does not submit a request.'));
  return lines;
}
function closeNumberConfirmation(){
  numberConfirmation=null;
  if($('number-confirm').open)$('number-confirm').close();
  updateControls();
}
function askNumber(action){
  if(numberConfirmation||busy&&!backgroundQuery||$('number-confirm').open)return;
  if(action==='start'&&$('get-number').disabled||action==='rotate'&&(!$('rotate')||$('rotate').disabled))return;
  try{inputCard()}catch(error){setError(error.message);cardInput.focus();return;}
  numberConfirmation={action,context:numberContext(),channel:selected,country:selectedCountry};
  $('number-confirm-title').textContent=action==='rotate'?tr('确认更换号码？','Switch to a new number?'):tr('确认获取新号码？','Get a new number?');
  $('number-confirm-body').replaceChildren(...numberNotes(action).map(note=>txt('p',note)));
  $('number-cancel').textContent=tr('取消','Cancel');
  $('number-accept').textContent=action==='rotate'?tr('确认换号','Confirm switch'):tr('确认获取','Confirm request');
  updateControls();$('number-confirm').showModal();$('number-cancel').focus();
}
$('number-cancel').onclick=closeNumberConfirmation;
$('number-confirm').addEventListener('close',()=>{numberConfirmation=null;updateControls()});
$('number-confirm').addEventListener('cancel',e=>{e.preventDefault();closeNumberConfirmation()});
$('number-accept').onclick=()=>{
  const choice=numberConfirmation;
  if(!choice)return;
  const valid=choice.context===numberContext()&&configured()&&!config.maintenance&&!document.hidden&&Date.now()>=nextActionAt;
  closeNumberConfirmation();
  if(!valid){setError(tr('号码或卡密状态已更新，请重新确认后操作。','The card or number changed. Please confirm again.'));return;}
  run(choice.action,{channel:choice.channel,country:choice.country,expectedAttempt:task?.attempt});
};

if(recoverRef?.mode==='rebind'){
  repeatRef=repeatRef||recoverRef;save('sms-repeat-session',repeatRef);
  recoverRef=null;save('sms-session',null);
}
function repeatError(message){$('repeat-error').textContent=message||'';$('repeat-error').hidden=!message;}
function clearRepeatPoll(){clearTimeout(repeatTimer);repeatTimer=null;}
function repeatOpen(){return $('repeat-dialog').open===true;}
function updateRepeatControls(){
  const foreground=repeatBusy&&!repeatBackground;
  const blocked=foreground||!configured()||config?.maintenance||Date.now()<nextActionAt;
  const locked=!!repeatTask;
  $('repeat-start').disabled=blocked||locked||!!repeatRef&&repeatRef.terminal!==true;
  $('repeat-recover').disabled=blocked;
  $('repeat-lookup').disabled=foreground||!configured()||Date.now()<nextActionAt;
  $('repeat-phone').readOnly=locked||foreground;$('repeat-card').readOnly=locked||foreground;
  $('repeat-source').readOnly=foreground;
  $('repeat-reset').hidden=!done(repeatTask);
  $('repeat-start').textContent=foreground?tr('正在处理…','Processing…'):repeatTask?.code?tr('已收到验证码','Code received'):
    repeatTask?tr('任务已提交，请查询','Task submitted; check status'):
    repeatRef&&repeatRef.terminal!==true?tr('请先恢复上次任务','Recover the previous task first'):tr('开始二次接码','Start again');
  $('repeat-recover').textContent=foreground?tr('正在查询…','Checking…'):tr('恢复 / 查询本次任务','Recover / Status');
  $('repeat-lookup').textContent=tr('查询号码','Find numbers');
  $('repeat-reset').textContent=tr('使用另一张新卡','Use another new card');
}
function drawRepeat(){
  const signature=JSON.stringify([lang,!!repeatRef,repeatTask]);
  if(signature===repeatSignature){updateRepeatControls();return;}
  repeatSignature=signature;
  const result=$('repeat-result');result.replaceChildren();
  if(!repeatTask){
    if(repeatRef)result.append(txt('p',tr('已保留本次任务，请填写同一张新卡并恢复查询。','Enter the same new card to recover the saved task.'),'sms-meta'));
    updateRepeatControls();return;
  }
  result.append(txt('div',repeatTask.code?tr('本次新验证码已收到','New code received'):done(repeatTask)?tr('本次任务已结束','Task ended'):
    repeatTask.uncertain?tr('提交结果待确认，请恢复查询','Submission uncertain; recover status'):
    tr('等待本次新验证码','Waiting for a new code'),'sms-state'));
  for(const [value,label,cls] of [[repeatTask.phoneNumber||repeatTask.phone,tr('复制号码','Copy number'),'sms-phone'],[repeatTask.code,tr('复制验证码','Copy code'),'sms-code']]){
    if(!value)continue;
    const row=txt('div','','sms-line'),copy=txt('button',label,'sms-copy');copy.type='button';
    const displayed=cls==='sms-phone'&&!String(value).startsWith('+')?'+'+value:String(value);
    const strong=txt('strong',displayed,cls);strong.dir='ltr';copy.onclick=()=>copyText(displayed,copy);
    row.append(strong,copy);result.append(row);
  }
  if(repeatTask.consumed===true)result.append(txt('p',tr('本次额度已核销；再次接码需使用另一张新卡。','Credit consumed. Another code requires a new card.'),'sms-meta'));
  updateRepeatControls();
}
function scheduleRepeat(){
  clearRepeatPoll();
  if(repeatOpen()&&repeatTask&&!done(repeatTask)&&repeatFailures<3)
    repeatTimer=setTimeout(()=>runRepeat('status',true),Math.max(2000,(Number(repeatTask.pollAfter)||5)*1000,nextActionAt-Date.now())+100);
}
async function runRepeat(action,automatic=false){
  if(repeatBusy||Date.now()<nextActionAt||!configured())return;
  if(action==='start'&&(repeatTask||config.maintenance))return;
  const card=repeatTask?.card||$('repeat-card').value.trim();
  const phone=$('repeat-phone').value.trim().replace(/[\s()-]/g,'');
  if(!/^[A-Za-z0-9_-]{1,64}$/.test(card)){repeatError(tr('请填写本次使用的新短效卡密。','Enter the new card used for this task.'));return;}
  if(action==='start'&&!/^\+?[0-9]{5,20}$/.test(phone)){repeatError(tr('请填写含国家区号的历史手机号。','Enter a historical phone with country code.'));return;}
  const hash=await fingerprint(card);
  if(repeatBusy)return;
  if(repeatRef&&repeatRef.terminal!==true&&(action==='start'||repeatRef.hash!==hash)){
    repeatError(tr('上次任务结果尚未确认，请使用上次的新卡恢复查询，勿换卡重复提交。','The previous task is unresolved. Recover it with the same new card before starting another.'));return;
  }
  if(action==='start'&&repeatRef?.hash===hash){repeatError(tr('这张卡已有提交记录，请先恢复 / 查询本次任务。','This card has a submitted task. Recover its status first.'));return;}
  if(action==='start'&&(card===(task?.card||cardInput.value.trim())||card===$('repeat-source').value.trim())){
    repeatError(tr('二次接码请使用另一张新卡，原卡仅用于查询历史号码。','Use a different new card. The original card is for historical lookup.'));return;
  }
  clearRepeatPoll();repeatBusy=true;repeatBackground=automatic;updateRepeatControls();
  if(!automatic){repeatFailures=0;repeatError('');}
  const ref=repeatRef?.hash===hash?repeatRef:null;
  const payload={card};
  if(ref?.session)payload.session=ref.session;
  if(action==='start'){
    payload.phone=phone;
    repeatRef={hash};save('sms-repeat-session',repeatRef);
    repeatTask={card,phone,uncertain:true};drawRepeat();
  }
  try{
    const data=await request('rebind/'+action,payload);
    const newCode=!!data.code&&data.code!==repeatTask?.code;
    if(!repeatTask||repeatTask.card!==card)repeatTask={card};
    repeatTask={...repeatTask,...data,card,uncertain:false};
    repeatRef={hash,session:repeatTask.session,terminal:done(repeatTask)};save('sms-repeat-session',repeatRef);
    if(repeatTask.phone||repeatTask.phoneNumber)$('repeat-phone').value=repeatTask.phoneNumber||repeatTask.phone;
    repeatFailures=0;repeatError('');
    if(repeatOpen()&&(!automatic||newCode))$('repeat-dialog').scrollTop=0;
  }catch(error){
    repeatError(error.message);
    if(error.uncertain&&repeatTask)repeatTask.uncertain=true;
    if(action==='start'&&error.status&&error.status<500&&!error.uncertain){repeatTask=null;repeatRef=null;save('sms-repeat-session',null);}
    if(automatic)repeatFailures=[401,403,404,409,422].includes(error.status)?3:repeatFailures+1;
  }finally{
    repeatBusy=false;repeatBackground=false;drawRepeat();scheduleRepeat();
  }
}
async function repeatLookup(){
  if(repeatBusy||Date.now()<nextActionAt)return;
  const card=$('repeat-source').value.trim();
  if(!/^[A-Za-z0-9_-]{1,64}$/.test(card)){repeatError(tr('请填写原短效卡密。','Enter the original card.'));return;}
  repeatBusy=true;updateRepeatControls();repeatError('');
  try{
    const data=await request('rebind/lookup',{card});
    $('repeat-history').replaceChildren();
    for(const row of data.phones||[]){
      const item=txt('div','','history-item');item.append(txt('strong',String(row.phone)));
      item.append(txt('p',typeof row.expires_at==='number'?tr('到期：','Expires: ')+cnTime(row.expires_at*1000):tr('有效期未知','Expiry unknown'),'sms-meta'));
      if(row.reason)item.append(txt('p',row.reason,'sms-meta'));
      const choose=txt('button',tr('使用此号码','Use this number'),'sms-copy');choose.type='button';
      choose.disabled=!!repeatTask||row.expired===true||row.usable===false||data.secondary_sms_supported!==true;
      choose.onclick=()=>{$('repeat-phone').value=String(row.phone);$('repeat-card').focus()};item.append(choose);$('repeat-history').append(item);
    }
    if(!data.phones?.length)$('repeat-history').append(txt('p',tr('此卡暂无历史号码，请核对原卡密。','No historical numbers found for this card.'),'sms-meta'));
  }catch(error){repeatError(error.message);}
  finally{repeatBusy=false;updateRepeatControls();scheduleRepeat();}
}
function rebindDialog(phone=''){
  if(!$('repeat-source').value)$('repeat-source').value=task?.card||cardInput.value.trim();
  if(phone&&!repeatTask)$('repeat-phone').value=phone;
  if(repeatTask?.card)$('repeat-card').value=repeatTask.card;
  if($('modal').open)hideModal();
  if(!repeatOpen())$('repeat-dialog').showModal();
  drawRepeat();scheduleRepeat();$('repeat-dialog').scrollTop=0;
}
$('repeat-close').onclick=()=>$('repeat-dialog').close();
$('repeat-dialog').addEventListener('close',clearRepeatPoll);
$('repeat-lookup-form').onsubmit=e=>{e.preventDefault();repeatLookup()};
$('repeat-start-form').onsubmit=e=>{e.preventDefault();runRepeat('start')};
$('repeat-recover').onclick=()=>runRepeat('status');
$('repeat-reset').onclick=()=>{
  if(!done(repeatTask)||repeatBusy)return;
  clearRepeatPoll();repeatTask=null;repeatRef=null;save('sms-repeat-session',null);
  $('repeat-card').value='';repeatError('');drawRepeat();$('repeat-card').focus();
};
cardInput.addEventListener('input',()=>{setError('');updateControls()});
revealCard.onclick=()=>{
  cardInput.type=cardInput.type==='password'?'text':'password';
  updateControls();
};
$('clear-card').onclick=()=>{cardInput.value='';setError('');updateControls();cardInput.focus()};
$('get-number').onclick=()=>askNumber('start');
cardInput.addEventListener('keydown',e=>{if(e.key==='Enter'&&!$('get-number').disabled){e.preventDefault();askNumber('start')}});
$('recover').onclick=()=>run('recover');
$('lookup').onclick=lookup;
$('rebind').onclick=()=>rebindDialog();
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){cardInput.type='password';closeNumberConfirmation();}
  updateControls();
});
window.addEventListener('pagehide',()=>{clearPoll();clearRepeatPoll();closeNumberConfirmation();cardInput.type='password';});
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
  $('repeat-source').placeholder=tr('输入曾获取该号码的原卡密','Enter the original card used for this number');
  $('repeat-card').placeholder=tr('输入本次使用的新卡密','Enter a new card for this task');
  drawChannels();drawTask();drawRepeat();drawFeed();drawStats();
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

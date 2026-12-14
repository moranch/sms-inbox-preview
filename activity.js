'use strict';
const ranges = {
  '1h': ['最近 1 小时', 'Past hour'],
  '24h': ['最近 24 小时', 'Past 24 hours'],
  '7d': ['最近 7 天', 'Past 7 days']
};
let period = '24h', offset = 0;
let paused = matchMedia('(prefers-reduced-motion: reduce)').matches;
let feed = null, stats = null, feedError = false, statsError = false;
let activeRequest = 0, feedPending = false, lastRefresh = 0;
const fmt = n => n.toLocaleString('en-US');
const isCount = n => Number.isSafeInteger(n) && n >= 0;
const isTime = n => isCount(n) && n < 8640000000000000;

async function readJSON(path) {
  const response = await fetch(path, {
    method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error',
    signal: AbortSignal.timeout(12000), headers: {Accept: 'application/json'}
  });
  if (!response.ok) throw new Error('Unavailable');
  const data = await response.json();
  if (data.mode !== 'live' || !isTime(data.generated)) throw new Error('Invalid snapshot');
  return data;
}

function drawFeed() {
  const rows = feed?.items || [];
  const canScroll = rows.length > 6;
  $('pause').disabled = !canScroll;
  const title = paused ? tr('继续轮播','Resume feed') : tr('暂停轮播','Pause feed');
  $('pause').setAttribute('aria-label', title);
  $('pause').title = title;
  $('pause').innerHTML = icon(paused ? 'play' : 'pause');
  $('feed-status').classList.toggle('paused', paused || !canScroll);
  $('last-sync').textContent = feed ? clock(feed.generated) + tr(' 更新',' updated') : '';
  $('feed').replaceChildren();
  if (!rows.length) {
    $('feed-status').textContent = feedError ? tr('暂不可用','Offline') : feed ? tr('已同步','Synced') : tr('正在同步','Loading');
    $('feed').textContent = feedError ? tr('动态获取失败，请稍后刷新','Activity unavailable. Try again later.') :
      feed ? tr('暂无使用记录','No activity yet') : tr('正在读取接码动态…','Loading activity…');
    $('feed').classList.add('no-data');
    return;
  }
  $('feed').classList.remove('no-data');
  $('feed-status').textContent = !canScroll ? tr('已同步','Synced') :
      paused ? tr('已暂停','Paused') : tr('自动轮播','Auto-scroll');
  offset %= rows.length;
  for(let i=0; i<Math.min(rows.length,6); i++){
    const row=rows[(offset+i)%rows.length];
    const item=document.createElement('div');
    item.className='feed-row';
    item.innerHTML='<div><span class="mask">•••••••••</span><time></time></div><span></span><strong></strong>';
    const time=item.querySelector('time');
    time.dateTime=new Date(row.at).toISOString();
    time.textContent=shortDate(row.at);
    item.children[1].textContent=fmt(row.total);
    item.lastChild.textContent=fmt(row.success);
    item.lastChild.classList.toggle('none',row.success===0);
    $('feed').append(item);
  }
}

function intervalText(bucket) {
  const from=shortDate(bucket.start), to=shortDate(bucket.end);
  const crossesDate=from.slice(0,5)!==to.slice(0,5);
  return (period==='7d'||crossesDate ? from : clock(bucket.start))+' – '+
      (crossesDate ? to : clock(bucket.end));
}
function drawStats() {
  const snapshot = stats?.window===period ? stats : null;
  all('[data-window]').forEach(el=>el.setAttribute('aria-pressed',String(el.dataset.window===period)));
  $('range-title').textContent=tr(ranges[period][0]+'成功收码',ranges[period][1]+' · Received');
  $('sync-mode').textContent=snapshot ? tr('全站数据','Sitewide') : statsError ? tr('暂不可用','Offline') : tr('同步中','Loading');
  $('sync-mode').classList.toggle('unavailable',!snapshot);
  $('all-time').textContent=snapshot?fmt(snapshot.all):'—';
  $('range-count').textContent=snapshot?fmt(snapshot.total):'—';
  $('total-sync').textContent=snapshot ? tr('更新于 ','Updated ')+clock(snapshot.generated)+tr(' · 北京时间',' · UTC+8') :
    statsError ? tr('统计获取失败，请稍后刷新','Statistics unavailable') : tr('正在读取服务方数据…','Loading provider statistics…');
  $('recent-time').textContent=snapshot?.latest ? tr('最近成功　','Last delivery　')+shortDate(snapshot.latest) : '';
  $('recent-time').hidden=!snapshot?.latest;
  const span=snapshot?.span;
  $('bucket-label').textContent=!span?'':span%3600===0 ?
    tr(span===3600?'每小时':'每 '+span/3600+' 小时',span===3600?'Hourly':span/3600+' hours') :
    tr('每 '+span/60+' 分钟',span/60+' minutes');
  const bars=$('chart'), slots=$('slots');
  const focusIndex=Array.from(bars.children).indexOf(document.activeElement);
  bars.replaceChildren();
  slots.replaceChildren();
  $('axis').replaceChildren();
  $('tip').textContent='';
  $('axis').hidden=$('tip').hidden=!snapshot?.total;
  bars.classList.toggle('no-data',!snapshot?.total);
  if (!snapshot || snapshot.total===0) {
    bars.textContent=snapshot ? tr('该时段暂无成功记录','No deliveries in this period') :
      statsError ? tr('暂无统计数据','Statistics unavailable') : tr('正在同步…','Loading…');
    slots.textContent=snapshot ? tr('此时段共 0 次','0 deliveries') : '—';
    return;
  }
  const series=snapshot.series;
  const max=Math.max(1,...series.map(item=>item.count));
  function highlight(i){
    Array.from(bars.children).forEach((b,k)=>b.classList.toggle('selected',i===k));
    $('tip').textContent=series[i].label+' · '+tr('成功 '+fmt(series[i].count)+' 次',fmt(series[i].count)+' received');
  }
  let last=0;
  series.forEach((bucket,i)=>{
    bucket.label=intervalText(bucket);
    if(bucket.count)last=i;
    const btn=document.createElement('button');
    btn.type='button';
    btn.setAttribute('aria-label',bucket.label+' '+tr('成功 '+fmt(bucket.count)+' 次',fmt(bucket.count)+' received'));
    const bar=document.createElement('i');
    bar.classList.toggle('has-value',bucket.count>0);
    bar.style.height=Math.round(96*bucket.count/max)+'%';
    btn.append(bar);
    btn.onmouseenter=btn.onfocus=btn.onclick=()=>highlight(i);
    bars.append(btn);
  });
  for(const t of [series[0].start,series[Math.floor(series.length/2)].start,series.at(-1).end]){
    const tick=document.createElement('span');
    tick.textContent=period==='7d'?shortDate(t).slice(0,5):clock(t);
    $('axis').append(tick);
  }
  if(focusIndex>=0&&focusIndex<series.length)bars.children[focusIndex].focus({preventScroll:true});
  else highlight(last);
  series.filter(row=>row.count).reverse().forEach(row=>{
    const slot=document.createElement('div');
    slot.className='slot';
    const label=document.createElement('span'),value=document.createElement('b');
    label.textContent=row.label;
    value.textContent=fmt(row.count)+tr(' 次',' codes');
    slot.append(label,value); slots.append(slot);
  });
}

async function fetchFeed(){
  if(feedPending)return;
  feedPending=true;
  try {
    const data=await readJSON('/api/activity');
    if (!Array.isArray(data.items)||data.items.length>8||data.items.some(r=>
      !isTime(r.at)||!isCount(r.total)||!isCount(r.success)||r.success>r.total))throw new Error('Bad feed');
    if(!feed || data.generated>=feed.generated)feed=data;
    feedError=false;
  }catch{feed=null;feedError=true;}
  finally{feedPending=false;drawFeed();}
}
async function fetchStats(){
  const id=++activeRequest;
  const selected=period;
  try{
    const data=await readJSON('/api/stats?window='+selected);
    if(id!==activeRequest)return;
    if(data.window!==selected || !isCount(data.all) || !isCount(data.total) || data.all<data.total ||
       !isCount(data.span) || !data.span || !Array.isArray(data.series) || data.series.length>120 ||
       (data.latest!=null&&!isTime(data.latest)) ||
       data.series.some(b=>!isTime(b.start)||!isTime(b.end)||b.start>=b.end||!isCount(b.count)) ||
       data.series.reduce((sum,b)=>sum+b.count,0)!==data.total)throw new Error('Bad statistics');
    stats=data;
    statsError=false;
  }catch{
    if(id!==activeRequest)return;
    stats=null;statsError=true;
  }
  drawStats();
}
async function refresh(manual=false){
  if($('refresh').disabled)return;
  lastRefresh=Date.now();
  $('refresh').disabled=true;
  if(manual)offset=0;
  try{
    await Promise.all([fetchFeed(),fetchStats()]);
    if(manual)toast(feedError||statsError?tr('部分数据暂不可用','Some data is unavailable'):tr('已读取最新数据','Data refreshed'));
  }finally{$('refresh').disabled=false;}
}
$('pause').onclick=()=>{paused=!paused;drawFeed()};
$('refresh').onclick=()=>refresh(true);
all('[data-window]').forEach(button=>button.onclick=()=>{
  if(period===button.dataset.window&&!statsError)return;
  period=button.dataset.window;statsError=false;stats=null;drawStats();fetchStats();
});
setInterval(()=>{
  if(paused||document.hidden||$('feed').matches(':hover')||!(feed?.items.length>6))return;
  offset++;drawFeed();
  $('feed').classList.remove('shift'); void $('feed').offsetWidth; $('feed').classList.add('shift');
},3000);
setInterval(()=>{if(!document.hidden)refresh()},30000);
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden&&Date.now()-lastRefresh>=30000)refresh();
});
refresh();

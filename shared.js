'use strict';
const $ = id => document.getElementById(id);
const all = selector => [...document.querySelectorAll(selector)];
const memory = {};
const read = (name, fallback) => {
  try { return JSON.parse(sessionStorage.getItem('sms-preview:'+name) ?? 'null') ?? fallback; }
  catch { return memory[name] ?? fallback; }
};
const save = (name, value) => {
  memory[name] = value;
  try { sessionStorage.setItem('sms-preview:'+name, JSON.stringify(value)); } catch {}
};
let lang = read('language','zh');
const tr = (zh,en) => lang==='en' ? en : zh;
const icon = name => '<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"/></svg>';
const cnTime = (ms=Date.now()) => new Date(ms+28800000).toISOString().replace('T',' ').slice(0,19).replaceAll('-','/');
const clock = ms => cnTime(ms).slice(11,16);
const shortDate = ms => cnTime(ms).slice(5,16);
function translate() {
  document.documentElement.lang=tr('zh-CN','en');
  all('[data-en]').forEach(el=>{
    if (!el.dataset.zh) el.dataset.zh=el.textContent;
    if (lang==='en') el.textContent=el.dataset.en;
    else el.textContent=el.dataset.zh;
  });
  all('[data-aria-en]').forEach(el=>{
    if (!el.dataset.ariaZh) el.dataset.ariaZh=el.getAttribute('aria-label');
    el.setAttribute('aria-label',tr(el.dataset.ariaZh,el.dataset.ariaEn));
  });
}
function showModal(title,body) {
  $('modal-title').textContent=title;
  $('modal-body').replaceChildren();
  $('modal-body').append(body);
  if(!$('modal').open) $('modal').showModal();
}
function hideModal() { $('modal').close(); }
$('modal').querySelector('.x').onclick=hideModal;
$('modal').addEventListener('click',e=>{
  if(e.target!==$('modal'))return;
  const box=e.target.getBoundingClientRect();
  if(e.clientX<box.left||e.clientX>box.right||e.clientY<box.top||e.clientY>box.bottom) hideModal();
});
let toastTimer;
function toast(message) {
  const el=$('modal').open ? $('modal') : document.body;
  el.append($('toast'));
  $('toast').textContent=message;
  $('toast').classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>$('toast').classList.remove('visible'),2400);
}

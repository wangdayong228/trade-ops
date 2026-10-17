'use strict';
const byId=id=>document.getElementById(id);
const channelLabels={NOT_CONFIGURED:'未配置，外部通知不可用',READY:'可尝试投递',COOLING_DOWN:'限流冷却中',BLOCKED:'通知受阻',STORAGE_UNAVAILABLE:'持久化不可用，停止派发'};
let generation=0,timer=null,controller=null,disposed=false,subjectCursor=null,alertCursor=null,detailId=null,eventCursor=null,notificationCursor=null;
const displayedSubjects={ 'risk-pools':new Set(),'risk-positions':new Set() },displayedAlerts=new Set();
const text=(tag,value)=>{const n=document.createElement(tag);n.textContent=value;return n;};
const clearTimer=()=>{if(timer!==null)clearTimeout(timer);timer=null;};
const query=extra=>new URLSearchParams({...byId('risk-account').value?{accountAlias:byId('risk-account').value}:{},...extra}).toString();
async function get(path,signal){const r=await fetch(path,{signal});const value=await r.json();if(!r.ok)throw new Error(`HTTP ${r.status}：${JSON.stringify(value)}`);return value;}
function subjects(id,page,append=false){
 if(!page||!Array.isArray(page.items))throw new Error(`${id}：期望对象列表`);
 if(!append){byId(id).replaceChildren();displayedSubjects[id].clear();}
 const seen=displayedSubjects[id];for(const s of page.items){if(seen.has(s.key))continue;seen.add(s.key);const row=text('div',`${s.accountAlias} / ${s.symbol??s.marginCoin} / ${s.mode} / ${s.side??'共享池'}`);row.className='risk-row';
  if(s.quantity!==null)row.append(text('p',`数量 ${s.quantity} ${s.quantityUnit}；标记价 ${s.markPrice??'未知'}；预估强平价 ${s.liquidationPrice??'未知'}`));
  for(const m of s.metrics){const value=m.ruleId==='LIQUIDATION'?`q=${s.side==='long'?'liq/mark':'mark/liq'}；标记价 ${s.markPrice??'未知'} / 强平价 ${s.liquidationPrice??'未知'}`:`${m.rawValue??'未知'} ${m.unit}`;
   row.append(text('p',`${m.ruleId}：${value}；${m.state==='VALID'?'来源样本有效，仍须检查账户覆盖':'最后已知 / '+m.state}；证据 ${new Date(m.observedAtMs).toISOString()}；${m.reason??''}`));}
  byId(id).append(row);
 }
}
function alerts(page,append=false){if(!Array.isArray(page.items))throw new Error('报警列表格式无效');if(!append){byId('risk-alerts').replaceChildren();displayedAlerts.clear();}for(const a of page.items){if(displayedAlerts.has(a.id))continue;displayedAlerts.add(a.id);const row=text('button',`${a.accountAlias} ${a.ruleId} ${a.active?'活动':'已结束'} ${a.severity}；${a.evidence.currentValidity}；${a.id}`);row.addEventListener('click',()=>{detailId=a.id;eventCursor=null;notificationCursor=null;void detail();});byId('risk-alerts').append(row);}alertCursor=page.nextCursor;byId('risk-more-alerts').disabled=!alertCursor;}
async function detail(extra={}){if(!detailId)return;const epoch=generation,id=detailId;try{const d=await get(`/api/position-risk/alerts/${encodeURIComponent(id)}?${query(extra)}`,controller?.signal);if(epoch!==generation||id!==detailId)return;eventCursor=d.events.nextCursor;notificationCursor=d.notifications.nextCursor;byId('risk-detail').textContent=JSON.stringify(d,null,2);byId('risk-more-events').disabled=!eventCursor;byId('risk-more-notifications').disabled=!notificationCursor;}catch(e){if(epoch===generation)byId('risk-message').textContent=e.message;}}
function render(o,a,append=false){
 if(!a||!Array.isArray(a.items)||!o?.pools||!o?.positions||![o.pools,o.positions].every(p=>Array.isArray(p.items)&&p.items.every(s=>typeof s.key==='string'&&Array.isArray(s.metrics))))throw new Error('风险列表格式检查失败');
 if(!o||typeof o.enabled!=='boolean'||!Array.isArray(o.accounts)||!o.summary||!Object.hasOwn(channelLabels,o.channel?.state))throw new Error('风险概览格式检查失败');
 subjects('risk-pools',o.pools,append);subjects('risk-positions',o.positions,append);alerts(a);
 byId('risk-summary').textContent=`${o.monitor?`模块 ${o.monitor.status}；${o.monitor.evidence?JSON.stringify(o.monitor.evidence):''}`:''}；${o.enabled?'监控已启用':'监控未启用'}；活动报警 ${o.summary.activeAlerts}，严重 ${o.summary.criticalAlerts}，覆盖缺口 ${o.summary.coverageGaps}`;
 byId('risk-channel').textContent=`钉钉：${channelLabels[o.channel.state]}；待发 ${o.channel.pendingCount}；重试未知 ${o.channel.retryUnknownCount}；历史未知 ${o.channel.historicalUnknownCount}；最近已接收 ${o.channel.lastAcceptedAtMs===null?'无':new Date(o.channel.lastAcceptedAtMs).toISOString()}`;
 byId('risk-coverage').textContent=o.accounts.map(a=>`${a.accountAlias}：${a.stale?'最后已知 / 当前陈旧或待刷新':'当前来源已刷新'}；${a.sourceStates.map(s=>`${s.part} ${s.state} ${s.reason??''}`).join('；')}`).join('\n');
 byId('risk-scope').textContent=o.supportedScope.join('\n');subjectCursor=o.positions.nextCursor??o.pools.nextCursor;byId('risk-more-subjects').disabled=!subjectCursor;
 byId('risk-content').dataset.stale=String(o.accounts.some(a=>a.stale));byId('risk-message').textContent=`本地读取时间 ${new Date(o.serverTimeMs).toISOString()}；陈旧时不能推断风险已恢复。`;
}
async function refresh(extra={}){
 clearTimer();controller?.abort();if(disposed||document.hidden)return;const epoch=++generation;controller=new AbortController();const requestController=controller;let deadline=null;
 try{const [o,a]=await Promise.race([Promise.all([get(`/api/position-risk?${query(extra)}`,controller.signal),get(`/api/position-risk/alerts?${query()}`,controller.signal)]),new Promise((_,reject)=>{deadline=setTimeout(()=>{requestController.abort();reject(new Error('本地监控读取超时：期望 10000ms 内完成'));},10000);})]);if(epoch!==generation||disposed||document.hidden)return;render(o,a,Boolean(extra.cursor));if(detailId)void detail();}
 catch(e){if(epoch===generation&&!disposed&&!document.hidden){byId('risk-content').dataset.stale='true';byId('risk-message').textContent=`数据陈旧，保留最后记录：${e.message}`;}}
 finally{if(deadline!==null)clearTimeout(deadline);if(epoch===generation&&!disposed&&!document.hidden)timer=setTimeout(()=>void refresh(),5000);}
}
byId('risk-refresh').addEventListener('click',()=>refresh());
byId('risk-account').addEventListener('change',()=>{detailId=null;byId('risk-detail').textContent='';void refresh();});
byId('risk-more-subjects').addEventListener('click',()=>refresh({cursor:subjectCursor}));
byId('risk-more-alerts').addEventListener('click',async()=>{const epoch=generation;try{const page=await get(`/api/position-risk/alerts?${query({cursor:alertCursor})}`,controller?.signal);if(epoch===generation)alerts(page,true);}catch(e){byId('risk-message').textContent=e.message;}});
byId('risk-more-events').addEventListener('click',()=>detail({cursor:eventCursor}));byId('risk-more-notifications').addEventListener('click',()=>detail({notificationCursor}));
document.addEventListener('visibilitychange',()=>{clearTimer();if(document.hidden){generation++;controller?.abort();}else void refresh();});
window.addEventListener('pagehide',()=>{disposed=true;generation++;clearTimer();controller?.abort();});
void refresh();

'use strict';
const byId=id=>document.getElementById(id);
const channelLabels={NOT_CONFIGURED:'未配置，外部通知不可用',READY:'可尝试投递',COOLING_DOWN:'限流冷却中',BLOCKED:'通知受阻',STORAGE_UNAVAILABLE:'持久化不可用，停止派发'};
let generation=0,timer=null,controller=null,disposed=false,subjectCursor=null,alertCursor=null,detailId=null,eventCursor=null,notificationCursor=null;
const displayedSubjects={ 'risk-pools':new Map(),'risk-positions':new Map() },displayedAlerts=new Set(),loadedAlerts=new Map();
let currentPolicy=null;
const text=(tag,value)=>{const n=document.createElement(tag);n.textContent=value;return n;};
const clearTimer=()=>{if(timer!==null)clearTimeout(timer);timer=null;};
const query=extra=>new URLSearchParams({...byId('risk-account').value?{accountAlias:byId('risk-account').value}:{},...extra}).toString();
async function get(path,signal){const r=await fetch(path,{signal});const value=await r.json();if(!r.ok)throw new Error(`HTTP ${r.status}：${JSON.stringify(value)}`);return value;}
const ruleLabels={LIQUIDATION:'强平接近度',BITGET_ISOLATED_MARGIN:'逐仓保证金率',OKX_MARGIN:'保证金率',BITGET_ADL:'ADL',OKX_ADL:'ADL',COVERAGE:'覆盖缺口'};
const metricStates={VALID:'来源样本有效，仍须检查账户覆盖',UNAVAILABLE:'暂不可用',UNSUPPORTED:'暂不支持',INVALID:'数据无效',NOT_APPLICABLE:'不适用'};
function subjectAlerts(subject){return [...loadedAlerts.values()].filter(a=>a.active&&a.subjectKey===subject.key&&a.accountAlias===subject.accountAlias&&a.exchangeId===subject.exchangeId);}
function severity(subject){const alarms=subjectAlerts(subject);return alarms.some(a=>a.severity==='CRITICAL')?2:alarms.length?1:0;}
function metricValue(subject,metric){
 if(metric.state!=='VALID')return metricStates[metric.state]??`未知状态 ${metric.state}`;
 if(metric.ruleId==='LIQUIDATION'){
  const numerator=subject.side==='long'?subject.liquidationPrice:subject.markPrice;
  const denominator=subject.side==='long'?subject.markPrice:subject.liquidationPrice;
  return `q = ${numerator??'未知'} / ${denominator??'未知'} ratio`;
 }
 return `${metric.rawValue??'未知'} ${metric.unit}`;
}
function metricThreshold(metric,alarms){
 const limits=alarms.find(a=>a.ruleId===metric.ruleId)?.evidence?.thresholds??currentPolicy?.rules?.[metric.ruleId];
 if(!limits)return '阈值待核对';
 const comparison=metric.ruleId==='OKX_MARGIN'?'≤':'≥';
 return `预警 ${comparison} ${limits.warning}；严重 ${comparison} ${limits.critical}`;
}
function subjectRow(subject,expanded){
 const alarms=subjectAlerts(subject),level=severity(subject);
 const row=text('details','');row.className=`risk-row ${level===2?'risk-critical':level===1?'risk-warning':''}`;
 row.dataset.riskKey=`subject:${subject.key}`;row.open=expanded.has(row.dataset.riskKey);
 const summary=text('summary','');summary.className='risk-row-summary';
 const identity=text('span','');identity.className='risk-identity';
 identity.append(text('strong',subject.symbol??subject.marginCoin),text('small',`${subject.exchangeId} / ${subject.accountAlias}`));
 identity.append(text('small',`${{cross:'全仓',crossed:'全仓',isolated:'逐仓'}[subject.mode]??subject.mode} / ${{long:'多头',short:'空头'}[subject.side]??'共享保证金池'}${subject.quantity===null?'':` / ${subject.quantity} ${subject.quantityUnit==='contracts'?'张':'基础币'}`}`));
 const signal=text('span',alarms.length?alarms.map(a=>`${ruleLabels[a.ruleId]??a.ruleId} ${a.severity==='CRITICAL'?'严重':'预警'}${a.evidence.currentValidity==='CURRENT'?'':'（最后已知）'}`).join('；'):'本页未见活动报警');signal.className='risk-signal';
 const values=text('span','');values.className='risk-key-values';
 for(const metric of subject.metrics){
  const cell=text('span','');cell.className='risk-key-metric'+(alarms.some(a=>a.ruleId===metric.ruleId)?' metric-alert':'');
  const sample=text('small',`样本 ${new Date(metric.observedAtMs).toISOString()}`);sample.className='risk-metric-time';
  const threshold=text('small',metricThreshold(metric,alarms));threshold.className='risk-metric-threshold';
  cell.append(text('small',ruleLabels[metric.ruleId]??metric.ruleId),text('strong',metricValue(subject,metric)),threshold,sample);
  values.append(cell);
 }
 summary.append(identity,signal,values);row.append(summary);
 const proof=text('div','');proof.className='risk-proof';
 for(const metric of subject.metrics){
  proof.append(text('p',`${ruleLabels[metric.ruleId]??metric.ruleId}：${metricValue(subject,metric)}；${metricStates[metric.state]??metric.state}；${metricThreshold(metric,alarms)}；原始值 ${metric.rawValue??'未知'} ${metric.unit}；来源 ${metric.sourceField}；样本 ${new Date(metric.observedAtMs).toISOString()}；${metric.reason??''}`));
 }
 proof.append(text('p',`标记价 ${subject.markPrice??'未知'} / 预估强平价 ${subject.liquidationPrice??'未知'}；强平口径 ${subject.side==='long'?'liq/mark':'mark/liq'}。账户覆盖、ADL 与保证金率独立判定。`));
 for(const alarm of alarms){
  const evidence=text('details','');evidence.dataset.riskKey=`alarm:${alarm.id}`;evidence.open=expanded.has(evidence.dataset.riskKey);evidence.append(text('summary',`${ruleLabels[alarm.ruleId]??alarm.ruleId} 报警证据`),text('pre',JSON.stringify(alarm,null,2)));proof.append(evidence);
 }
 row.append(proof);return row;
}
function drawSubjects(id){
 const expanded=new Set();
 function rememberOpen(element){
  if(element.open&&element.dataset.riskKey)expanded.add(element.dataset.riskKey);
  for(const child of element.children)rememberOpen(child);
 }
 rememberOpen(byId(id));
 const items=[...displayedSubjects[id].values()].sort((a,b)=>severity(b)-severity(a));
 byId(id).replaceChildren(...items.map(subject=>subjectRow(subject,expanded)));
 if(!items.length)byId(id).append(text('p','当前分页无对象；请结合账户覆盖与其他分页核对。'));
}
function subjects(id,page,append=false){
 if(!page||!Array.isArray(page.items))throw new Error(`${id}：期望对象列表`);
 const seen=displayedSubjects[id];if(!append)seen.clear();
 for(const subject of page.items)seen.set(subject.key,subject);
 drawSubjects(id);
}
function alerts(page,append=false){
 if(!Array.isArray(page.items))throw new Error('报警列表格式无效');
 if(!append){byId('risk-alerts').replaceChildren();displayedAlerts.clear();loadedAlerts.clear();}
 for(const alarm of page.items){
  if(displayedAlerts.has(alarm.id))continue;displayedAlerts.add(alarm.id);loadedAlerts.set(alarm.id,alarm);
  const subject=alarm.evidence?.subject;
  const row=text('button',`${alarm.accountAlias} / ${subject?.symbol??subject?.marginCoin??alarm.subjectKey} / ${ruleLabels[alarm.ruleId]??alarm.ruleId}：${alarm.active?'活动':'已结束'} ${alarm.severity}；${alarm.evidence.currentValidity}；${alarm.id}`);
  row.className=`risk-alert-link ${alarm.active?(alarm.severity==='CRITICAL'?'risk-critical':'risk-warning'):''}`;
  row.addEventListener('click',()=>{detailId=alarm.id;eventCursor=null;notificationCursor=null;void detail();});byId('risk-alerts').append(row);
 }
 alertCursor=page.nextCursor;byId('risk-more-alerts').disabled=!alertCursor;
 if(append){drawSubjects('risk-positions');drawSubjects('risk-pools');}
}
async function detail(extra={}){if(!detailId)return;const epoch=generation,id=detailId;try{const d=await get(`/api/position-risk/alerts/${encodeURIComponent(id)}?${query(extra)}`,controller?.signal);if(epoch!==generation||id!==detailId)return;eventCursor=d.events.nextCursor;notificationCursor=d.notifications.nextCursor;byId('risk-detail').textContent=JSON.stringify(d,null,2);byId('risk-more-events').disabled=!eventCursor;byId('risk-more-notifications').disabled=!notificationCursor;}catch(e){if(epoch===generation)byId('risk-message').textContent=e.message;}}
function render(o,a,append=false){
 if(!a||!Array.isArray(a.items)||!o?.pools||!o?.positions||![o.pools,o.positions].every(p=>Array.isArray(p.items)&&p.items.every(s=>typeof s.key==='string'&&Array.isArray(s.metrics))))throw new Error('风险列表格式检查失败');
 if(!o||typeof o.enabled!=='boolean'||!Array.isArray(o.accounts)||!o.summary||!Object.hasOwn(channelLabels,o.channel?.state))throw new Error('风险概览格式检查失败');
 currentPolicy=o.policy;alerts(a);subjects('risk-pools',o.pools,append);subjects('risk-positions',o.positions,append);
 byId('risk-focus').textContent=`活动报警 ${o.summary.activeAlerts} 条，严重 ${o.summary.criticalAlerts} 条；覆盖缺口 ${o.summary.coverageGaps}。`;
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
window.addEventListener('pageshow',()=>{if(!disposed)return;disposed=false;void refresh();});
void refresh();

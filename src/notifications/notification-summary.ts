import type { AlertState } from '../position-risk/risk-evaluator.js';
import type { RiskMetric,RiskSubject } from '../position-risk/risk-observation.js';
import type { RiskThresholds } from '../position-risk/risk-policy.js';
import type { FrozenNotificationPayload } from '../monitoring/hedge-monitoring-types.js';
import { validateRiskAlert } from '../monitoring/monitoring-records.js';

export function riskNotificationPayload(input:unknown):FrozenNotificationPayload {
 const alert=validateRiskAlert(input),subject=alert.evidence.subject as RiskSubject|undefined,metric=alert.evidence.metric as RiskMetric|undefined;
 const current=alert.evidence.currentValidity==='CURRENT';
 const status=!alert.active?'此前异常，现已恢复':alert.ruleId==='COVERAGE'?'当前数据覆盖异常':!current?'最后已知风险，当前无法核实':'当前仍异常';
 const limits=alert.evidence.thresholds as RiskThresholds|undefined;
 const lines=[status,`报警：${alert.id}`,`账户：${alert.accountAlias}；交易所：${alert.exchangeId}`,
  subject?`${subject.scope==='POOL'?'保证金池':'仓位'}：${subject.symbol??subject.marginCoin}；${subject.product}；${subject.mode}；${subject.side??'共享风险'}`:`数据来源：${String(alert.evidence.part)}`,
  metric?metric.ruleId==='LIQUIDATION'?`标记价 ${subject?.markPrice??'未知'}；预估强平价 ${subject?.liquidationPrice??'未知'}；q=${subject?.side==='long'?'liq/mark':'mark/liq'}，无量纲接近度`:
   `指标 ${metric.sourceField}：${metric.rawValue??'未知'} ${metric.unit}`:`来源当前无可信覆盖；过期间隔 ${String(alert.evidence.ageMs??'未知')}ms，完整原因见页面`,
  limits?`警告 ${alert.ruleId==='OKX_MARGIN'?'≤':'≥'}${limits.warning}；严重 ${alert.ruleId==='OKX_MARGIN'?'≤':'≥'}${limits.critical}`:'覆盖警告 30 秒、严重 120 秒；字段非法立即警告',
  `当前有效性：${String(alert.evidence.currentValidity)}；当前级别 ${alert.severity}；历史最高 ${alert.highestSeverity}`,
  `发生：${new Date(alert.firstSeenAtMs).toISOString()}；证据：${new Date(metric?.observedAtMs??alert.lastObservedAtMs).toISOString()}`,
  alert.active?'未验证已发生强平或 ADL':`结束依据：${endReason(alert)}`,
  `规则版本：${String(alert.evidence.policyVersion)}`,
  ...(alert.evidence.policyChangedFrom?[`规则已变更：${String(alert.evidence.policyChangedFrom)} → ${String(alert.evidence.policyVersion)}；按新规则判断，不代表市场风险自行恢复`]:[]),
  ...(alert.evidence.previousInstanceId?[`上次报警实例：${String(alert.evidence.previousInstanceId)}`]:[]),
  '请在 Trade Ops 持仓风险页按报警 ID 查看详情；本机页面地址不用于手机远程访问。'];
 return {title:`Trade Ops 持仓风险｜${!alert.active?'已结束':alert.severity==='CRITICAL'?'严重':'警告'}｜${alert.ruleId}`,text:lines.map(escapeMarkdown).join('\n'),atAll:false};
}
function escapeMarkdown(value:string):string {return value.replace(/[\r\n]/g,' ').replace(/[\\`*_{}\[\]()#+.!<>|~]/g,'\\$&');}
function endReason(alert:AlertState):string {
 return alert.endReason==='POSITION_ABSENT'?'连续两轮完整清单中持仓不再可见；不能归因于强平或 ADL':alert.endReason==='NO_ESTIMATED_LIQUIDATION'?'交易所当前无估计强平价（Bitget 官方低风险语义）':'连续两轮可信样本满足当前规则恢复阈值';
}

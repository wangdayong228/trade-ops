import { riskNotificationPayload } from './notification-summary.js';
import type {
  FrozenNotificationPayload,
  HedgeAlert,
  OutboxNotification
} from '../monitoring/hedge-monitoring-types.js';

const kinds: Record<OutboxNotification['kind'], string> = {
  FIRST: '首次',
  UPGRADE: '升级',
  RECOVERY: '恢复',
  REMINDER: '持续提醒',
  SUMMARY: '当前摘要'
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function field(value: unknown): string {
  if (value === null || value === undefined) return '未知';
  if (!['string', 'number', 'boolean'].includes(typeof value))
    return '详见监控页';
  const text = String(value);
  if (text.length > 160)
    return `字段过长（${text.length} 字符），完整证据请按任务 ID 查看`;
  return text
    .replace(/https?:\/\/\S+/gi, '链接已省略')
    .replace(/\s+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@/g, '＠')
    .replace(/[\\`*_{}\[\]()#+!|~]/g, '\\$&');
}

/** Send a bounded business summary. Full error chains remain in the page and immutable events. */
export function notificationPayload(
  alert: HedgeAlert,
  kind: OutboxNotification['kind']
): FrozenNotificationPayload {
  if (alert.sourceKind === 'POSITION_RISK') return riskNotificationPayload(alert.evidence);
  const evidence = record(alert.evidence);
  const previous = record(evidence.previousFailure);
  const original = Object.keys(previous).length ? previous : evidence;
  const context = record(evidence.context ?? original.context);
  const failure = record(original.failure ?? original);
  const guard = record(failure.evidence);
  const diagnostic = record(guard.evidence ?? failure.evidence);
  const quantities = record(context.quantities);
  const check =
    failure.check ??
    guard.check ??
    guard.reason ??
    failure.step ??
    failure.reason ??
    alert.ruleCode;
  const actual =
    failure.actual ??
    guard.actual ??
    failure.reason ??
    failure.failureCode ??
    diagnostic.message ??
    failure.message ??
    failure.disposition ??
    alert.ruleCode;
  const elapsed = Math.max(
    0,
    Date.parse(alert.recoveredAt ?? alert.updatedAt) -
      Date.parse(alert.firstSeenAt)
  );
  return {
    title: `Trade Ops 对冲报警｜${alert.active ? (alert.severity === 'CRITICAL' ? '严重' : '警告') : '已恢复'}｜${kinds[kind]}｜${field(check)}：${field(actual)}`,
    text: [
      alert.active ? '当前仍异常' : '此前异常，现已恢复',
      `任务：${field(alert.strategyId ?? '监控服务')}；报警：${field(alert.id)}`,
      `交易对：${field(context.symbol)}；现货：${field(context.spotExchangeId)}；合约：${field(context.contractExchangeId)}`,
      `状态：${field(context.state)}；步骤：${field(context.step)}`,
      `失败检查：${field(check)}；期望：${field(failure.expected ?? guard.expected)}；实际：${field(actual)}`,
      `现货成交：${field(quantities.spotBase)}；合约成交：${field(quantities.contractBase)}；残差：${field(quantities.residualBase)}（基础币）`,
      `数量证据：${field(context.quantitiesAt)}`,
      `发生：${alert.firstSeenAt}；证据：${alert.updatedAt}；持续：${elapsed} 毫秒`,
      `当前级别：${alert.severity}；历史最高：${alert.highestSeverity}`,
      alert.recoveredAt
        ? `恢复：${alert.recoveredAt}；恢复证据：${field(evidence.recoveredBy ?? evidence.check)}`
        : '系统未验证处置结果',
      '以上为业务摘要；完整脱敏证据请在对冲监控页按任务 ID 查看。'
    ].join('\n'),
    atAll: false
  };
}

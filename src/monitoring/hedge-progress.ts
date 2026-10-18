import type {
  StrategyRecord,
  StrategyOrderRecord
} from '../storage/strategy-repository.js';
import type {
  CurrentAction,
  MonitoringSnapshot
} from './hedge-monitoring-types.js';

export function orderProgress(
  order: StrategyOrderRecord,
  actions: readonly CurrentAction[],
  snapshot: MonitoringSnapshot | null
): string {
  if (actions.some((a) => a.step === 'SUBMITTING' && a.role === order.role))
    return 'SUBMITTING';
  if (order.submissionDisposition === 'DEFINITELY_NOT_SUBMITTED')
    return 'NOT_SUBMITTED';
  const remote = order.snapshot;
  if (remote) {
    if (remote.status === 'open')
      return /[1-9]/.test(remote.filledBaseQuantity)
        ? 'PARTIALLY_FILLED'
        : 'OPEN';
    return {
      closed: 'TERMINAL',
      canceled: 'CANCELED',
      rejected: 'REJECTED',
      unknown: 'UNKNOWN'
    }[remote.status];
  }
  const submission = snapshot?.submissions?.find((a) => a.role === order.role);
  return submission?.outcome === 'SUCCEEDED'
    ? 'ACCEPTED'
    : submission
      ? 'UNCERTAIN'
      : 'PLANNED';
}

export function hedgeStages(
  strategy: StrategyRecord,
  orders: readonly StrategyOrderRecord[],
  snapshot: MonitoringSnapshot | null,
  actions: readonly CurrentAction[],
  applicable: boolean,
  verified: boolean
) {
  type Status =
    | 'COMPLETED'
    | 'RUNNING'
    | 'WAITING'
    | 'BLOCKED'
    | 'NOT_NEEDED'
    | 'UNKNOWN';
  const stage = (
    key: string,
    label: string,
    status: Status,
    reason: string
  ) => ({ key, label, status, reason });
  const report = applicable ? snapshot?.report : null;
  const complete = report?.complete === true;
  const gtc = orders.find((o) => o.role.endsWith('GTC'));
  const initial = orders.filter((o) => o.role.endsWith('MARKET'));
  const ended = ['HEDGED', 'FAILED', 'HEDGE_INCOMPLETE'].includes(
    strategy.state
  );
  const blocked = !!snapshot?.guard || report?.result.kind === 'pending';
  const preparing = actions.some((a) =>
    [
      'CONFIRMATION_RECHECK',
      'PREPARING',
      'ACCOUNT_SETTINGS',
      'ACCOUNT_GUARD',
      'PLANNING'
    ].includes(a.step)
  );
  const initialRunning = actions.some(
    (a) => a.step === 'SUBMITTING' && a.role?.endsWith('MARKET')
  );
  const marketVerified =
    complete &&
    initial.length > 0 &&
    initial.every((o) =>
      report.checks.some(
        (c) =>
          c.role === o.role &&
          c.check === 'orderStatus' &&
          c.status === 'PASSED'
      )
    );
  const checking = actions.some((a) => a.step === 'RECONCILING');
  const unused = ended && complete && !gtc && strategy.mode === 'CONCURRENT';
  return [
    stage(
      'CONFIRM',
      '确认 / 准备',
      strategy.state === 'PREFLIGHT_INVALIDATED'
        ? 'BLOCKED'
        : strategy.state === 'PENDING_CONFIRMATION'
          ? preparing
            ? 'RUNNING'
            : 'WAITING'
          : initial.length
            ? 'COMPLETED'
            : preparing
              ? 'RUNNING'
              : blocked
                ? 'BLOCKED'
                : 'WAITING',
      strategy.state === 'PREFLIGHT_INVALIDATED'
        ? '预检失效，查看具体失败证据'
        : '等待确认或本模式订单计划'
    ),
    stage(
      'INITIAL',
      '初始订单执行',
      marketVerified
        ? 'COMPLETED'
        : initialRunning
          ? 'RUNNING'
          : blocked
            ? 'BLOCKED'
            : initial.length
              ? 'WAITING'
              : 'WAITING',
      initial.length ? '逐腿提交与查回见订单卡' : '尚未规划本模式初始订单'
    ),
    stage(
      'MARKET_CHECK',
      '市价腿对账',
      marketVerified
        ? 'COMPLETED'
        : checking && !gtc
          ? 'RUNNING'
          : blocked
            ? 'BLOCKED'
            : 'WAITING',
      marketVerified ? '本模式市价订单均已验证' : '须覆盖全部初始订单'
    ),
    stage(
      'GTC',
      'GTC 对冲',
      unused
        ? 'NOT_NEEDED'
        : gtc
          ? complete && ended
            ? 'COMPLETED'
            : actions.some((a) => a.role === gtc.role)
              ? 'RUNNING'
              : blocked
                ? 'BLOCKED'
                : 'WAITING'
          : actions.some(
                (a) =>
                  a.step === 'GTC_RULES' ||
                  a.step === 'GTC_PRICE' ||
                  a.step === 'PLANNING_GTC'
              )
            ? 'RUNNING'
            : blocked
              ? 'BLOCKED'
              : 'WAITING',
      unused
        ? '并发两腿直接匹配，无需补单'
        : gtc
          ? '继续查回既有 GTC；成交与剩余见订单卡'
          : '尚待对账授权，不代表将重新下单'
    ),
    stage(
      'FINAL',
      '最终对账',
      ended && complete
        ? 'COMPLETED'
        : checking && !!gtc
          ? 'RUNNING'
          : ended
            ? 'UNKNOWN'
            : 'WAITING',
      ended && !complete ? '终态缺少适用完整报告' : '最终结果须有完整报告'
    ),
    stage(
      'RESULT',
      '结果',
      verified ? 'COMPLETED' : ended ? 'BLOCKED' : 'WAITING',
      verified
        ? '完整性已验证'
        : ended
          ? '查看失败原因、报告或完整性缺口'
          : '对冲尚未结束'
    )
  ];
}

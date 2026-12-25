(() => {
'use strict';
const byId = (id) => document.getElementById(id);
const states = {
  PENDING_CONFIRMATION: '待确认',
  PREFLIGHT_INVALIDATED: '预检已失效',
  EXECUTING: '对冲中',
  WAITING_HEDGE: '对冲中 · 等待 GTC 成交',
  HEDGED: '已对冲',
  HEDGE_INCOMPLETE: '对冲不完整 · 需处理',
  FAILED: '对冲失败'
};
const steps = {
  EXECUTION: '执行调度中',
  CONFIRMATION_RECHECK: '确认复检中',
  ACCOUNT_SETTINGS: '检查合约账户设置中',
  ACCOUNT_GUARD: '核对账户守卫中',
  PREPARING: '准备预算 / 委托中',
  PLANNING: '保存订单计划中',
  SUBMITTING: '提交中',
  RECONCILING: '完整对账中',
  VERIFYING_ORDER: '核对订单中',
  EXCHANGE_LOOKUP: '按订单 ID 查回中',
  CLIENT_LOOKUP: '按 client ID 查回中',
  SNAPSHOT_PERSISTENCE: '保存并验证订单快照中',
  STATE_WRITE: '写入对账后的策略状态中',
  GTC_RULES: '检查 GTC 补单条件中',
  GTC_PRICE: '量化 GTC 限价中',
  PLANNING_GTC: '保存 GTC 订单计划中',
  RECOVERING: '恢复核实中'
};
const roles = {
  SPOT_MARKET: '现货首单',
  CONTRACT_MARKET: '合约首单',
  SPOT_HEDGE_GTC: '现货 GTC',
  CONTRACT_HEDGE_GTC: '合约 GTC'
};
const checkLabels = {
  roleTopology: '角色与拓扑',
  orderIdentity: '订单查回及身份',
  snapshotPersistence: '快照与本地一致性',
  quantityConservation: '委托与成交数量',
  orderStatus: '订单状态',
  residualExplanation: '残差解释',
  stateWrite: '状态写入'
};
const checkStatus = {
  PASSED: '通过',
  FAILED: '未通过',
  NOT_RUN: '未执行',
  NOT_APPLICABLE: '不适用'
};
const notificationStatus = {
  PENDING: '待发送 / 等待重试',
  SENDING: '发送中',
  DELIVERED: '钉钉已接收',
  UNKNOWN: '投递结果未知 · 可能已接收，重试可能重复',
  BLOCKED: '发送受阻 · 待修复'
};
const progressLabels = {
  SUBMITTING: '提交中',
  NOT_SUBMITTED: '确认交易所未创建订单',
  PLANNED: '已规划，尚无提交回执',
  ACCEPTED: '提交已受理，待查回',
  UNCERTAIN: '提交结果不确定，继续查回原单',
  OPEN: '未成交 / 挂单中',
  PARTIALLY_FILLED: '部分成交',
  TERMINAL: '已终态（以实际成交量为准）',
  CANCELED: '已撤销',
  REJECTED: '被拒绝',
  UNKNOWN: '状态未知'
};
const stageLabels = {
  COMPLETED: '已完成',
  RUNNING: '进行中',
  WAITING: '等待',
  BLOCKED: '阻塞',
  NOT_NEEDED: '不需要',
  UNKNOWN: '证据不足'
};
const eventLabels = {
  action_started: '步骤开始',
  action_finished: '步骤结束',
  reconciliation: '对账报告',
  order_snapshot: '订单快照',
  alert_changed: '报警发生 / 变化',
  alert_recovered: '报警恢复',
  gap: '观测缺口',
  actions_interrupted: '上次动作已中断',
  notification_attempt: '通知发送尝试',
  notification_result: '通知发送结果',
  notification_summary: '当前状态摘要',
  monitoring_fault: '监控故障'
};
const notificationKinds = {
  FIRST: '首次',
  UPGRADE: '升级',
  RECOVERY: '恢复',
  REMINDER: '持续提醒',
  SUMMARY: '当前状态摘要'
};
const ruleLabels = {
  INTEGRITY_CONFLICT: '完整性证据冲突',
  REPORT_GAP: '完整性报告缺口',
  EXECUTION_BLOCKED: '执行守卫阻塞',
  EXPOSURE_BLOCKED: '已知残差受阻',
  INTEGRITY_UNCONFIRMED: '完整性待查证',
  GTC_WAIT: 'GTC 等待超时',
  EXECUTION_STALLED: '执行无进展',
  CHECK_STALE: '检查未更新',
  MONITORING_FAULT: '监控故障',
  FAILED: '对冲失败',
  HEDGE_INCOMPLETE: '对冲不完整'
};
let selected = new URLSearchParams(window.location.search).get('id') || '';
let refreshTimer = null,
  controller = null,
  inFlight = false,
  queued = false,
  generation = 0,
  disposed = false,
  lastAt = null;
let tasksCursor = null,
  eventsCursor = null,
  alertsCursor = null,
  taskRows = [],
  eventRows = [],
  alertRows = [];
const node = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
};
const date = (value) =>
  value === null
    ? '尚无记录'
    : `${new Date(value).toLocaleString()}（本地时区）`;
const qty = (value) => (value === null ? '待确认' : value);
const details = (title, value) => {
  const el = node('details');
  el.append(
    node('summary', title),
    node('pre', JSON.stringify(value, null, 2))
  );
  return el;
};
function invalid(field, expected, value) {
  throw new Error(
    `监控响应 ${field} 校验失败：期望 ${expected}，实际 ${JSON.stringify(value)}`
  );
}
function object(value, field) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    invalid(field, '对象', value);
  return value;
}
function array(value, field) {
  if (!Array.isArray(value)) invalid(field, '数组', value);
  return value;
}
function timestamp(value, field, nullable = true) {
  if (nullable && value === null) return;
  if (
    typeof value !== 'string' ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  )
    invalid(field, 'UTC ISO 时间', value);
}
function decimal(value, field, nullable = true) {
  if (nullable && value === null) return;
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value))
    invalid(field, '非负十进制字符串', value);
}
function quantities(q) {
  object(q, 'quantities');
  for (const key of [
    'spotBase',
    'contractBase',
    'matchedBase',
    'residualBase',
    'matchingPercent'
  ])
    decimal(q[key], `quantities.${key}`);
  if (
    q.residualBase === null &&
    (q.matchedBase !== null ||
      q.matchingPercent !== null ||
      q.direction !== null)
  )
    invalid('quantities', '残差待确认时不宣称匹配结论', q);
  if (
    q.residualBase !== null &&
    (q.spotBase === null || q.contractBase === null || q.matchedBase === null)
  )
    invalid('quantities', '已知残差须有双腿数量证据', q);
  if (
    q.residualBase !== null &&
    q.residualBase !== '0' &&
    q.matchingPercent === '100.00'
  )
    invalid('matchingPercent', '非零残差不显示 100%', q.matchingPercent);
  if (
    ![null, 'BALANCED', 'SPOT_EXCESS', 'CONTRACT_EXCESS'].includes(q.direction)
  )
    invalid('direction', '已知方向或 null', q.direction);
}
function health(value, field = 'health') {
  object(value, field);
  if (!['READY', 'DEGRADED'].includes(value.status))
    invalid(field + '.status', 'READY / DEGRADED', value.status);
}
function pageCursor(value) {
  if (value !== null && (typeof value !== 'string' || value.length > 4096))
    invalid('nextCursor', '有界游标或 null', value);
}
function common(data) {
  object(data, 'response');
  timestamp(data.generatedAt, 'generatedAt', false);
  if (Object.hasOwn(data, 'nextCursor')) pageCursor(data.nextCursor);
  return data;
}
function validateRow(row) {
  object(row, 'task');
  if (!Object.hasOwn(states, row.state))
    invalid('state', '合法策略状态', row.state);
  if (typeof row.strategyId !== 'string')
    invalid('strategyId', '字符串', row.strategyId);
  quantities(row.quantities);
  array(row.currentActions, 'currentActions');
  for (const a of row.currentActions) {
    timestamp(a.startedAt, 'action.startedAt', false);
    timestamp(a.observedAt, 'action.observedAt', false);
    if (
      typeof a.step !== 'string' ||
      !Number.isFinite(a.elapsedMs) ||
      a.elapsedMs < 0
    )
      invalid('currentActions', '动作名称和非负耗时', a);
  }
  if (
    typeof row.integrityVerified !== 'boolean' ||
    typeof row.reportApplicable !== 'boolean'
  )
    invalid(
      'integrityVerified / reportApplicable',
      '布尔值',
      row.integrityVerified
    );
  if (
    row.integrityVerified &&
    (row.state !== 'HEDGED' ||
      !row.reportApplicable ||
      row.quantities.residualBase !== '0' ||
      row.quantities.matchingPercent !== '100.00')
  )
    invalid('integrityVerified', '适用报告和无残差的 HEDGED', row);
}
function validateDetail(data) {
  common(data);
  validateRow(data);
  array(data.orders, 'orders');
  array(data.alerts, 'alerts');
  array(data.notificationHistory, 'notificationHistory');
  object(data.units, 'units');
  if (typeof data.units.base !== 'string' || data.units.quote !== 'USDT')
    invalid('units', '基础币与 USDT 报价单位', data.units);
  decimal(data.units.contractSize, 'units.contractSize', false);
  for (const stage of array(data.stages, 'stages'))
    if (
      !Object.hasOwn(stageLabels, stage.status) ||
      typeof stage.label !== 'string' ||
      typeof stage.reason !== 'string'
    )
      invalid('stages', '事实阶段与合法状态', stage);
  for (const order of data.orders) {
    if (
      !Object.hasOwn(roles, order.role) ||
      !Object.hasOwn(progressLabels, order.progress)
    )
      invalid('order', '合法角色与进度', order);
    object(order.request, 'order.request');
    decimal(order.request.baseQuantity, 'order.request.baseQuantity', false);
    if (order.snapshot !== null) {
      object(order.snapshot, 'order.snapshot');
      decimal(order.snapshot.filledBaseQuantity, 'order.filled', false);
      decimal(order.snapshot.remainingBaseQuantity, 'order.remaining');
      if (
        !['open', 'closed', 'canceled', 'rejected', 'unknown'].includes(
          order.snapshot.status
        )
      )
        invalid('order.status', '合法订单状态', order.snapshot.status);
    }
  }
  decimal(data.targetBase, 'targetBase', false);
  health(data.health);
  for (const n of data.notificationHistory) {
    if (
      !Object.hasOwn(notificationKinds, n.kind) ||
      !Object.hasOwn(notificationStatus, n.status) ||
      !Number.isSafeInteger(n.attemptCount) ||
      n.attemptCount < 0 ||
      !Number.isSafeInteger(n.failureCount) ||
      n.failureCount < 0
    )
      invalid('notification', '合法类型、状态和次数', n);
    timestamp(n.nextAttemptAt, 'notification.nextAttemptAt', false);
  }
  if (data.report !== null) {
    object(data.report, 'report');
    array(data.report.checks, 'report.checks');
    for (const c of data.report.checks)
      if (!Object.hasOwn(checkStatus, c.status))
        invalid('check.status', '检查状态', c.status);
  }
  if (
    data.integrityVerified &&
    (data.state !== 'HEDGED' ||
      !data.reportApplicable ||
      data.report?.complete !== true ||
      data.quantities.residualBase !== '0' ||
      data.quantities.matchingPercent !== '100.00')
  )
    invalid(
      'integrityVerified',
      'HEDGED 和适用完整报告证明非零匹配',
      data.integrityVerified
    );
  return data;
}
function validateList(data) {
  common(data);
  array(data.items, 'items').forEach(validateRow);
  object(data.summary, 'summary');
  for (const key of [
    'total',
    'pending',
    'executing',
    'waiting',
    'verified',
    'needsAttention'
  ])
    if (!Number.isSafeInteger(data.summary[key]) || data.summary[key] < 0)
      invalid('summary.' + key, '非负计数', data.summary[key]);
  object(data.notifications, 'notifications');
  if (
    !['READY', 'NOT_CONFIGURED', 'BLOCKED'].includes(data.notifications.status)
  )
    invalid('notifications.status', '合法通道状态', data.notifications.status);
  health(data.health);
  return data;
}
function validateEvents(data) {
  common(data);
  for (const item of array(data.items, 'events')) {
    timestamp(item.recordedAt, 'event.recordedAt', false);
    if (
      !['monitoring', 'order'].includes(item.source) ||
      !Number.isSafeInteger(item.id)
    )
      invalid('event.id', '来源与整数 ID', item);
  }
  return data;
}
function validateAlerts(data) {
  common(data);
  health(data.health);
  for (const item of array(data.items, 'alerts'))
    if (
      !['WARNING', 'CRITICAL'].includes(item.severity) ||
      typeof item.active !== 'boolean'
    )
      invalid('alert', '级别和活动状态', item);
  return data;
}
function renderSummary(data) {
  const items = [
    ['执行中', data.summary.executing],
    ['等待 GTC', data.summary.waiting],
    ['待确认', data.summary.pending],
    ['完整性已验证', data.summary.verified],
    ['需处理', data.summary.needsAttention],
    ['全部任务', data.summary.total]
  ];
  byId('hedge-summary').replaceChildren(
    ...items.map(([label, value]) => {
      const el = node('div', undefined, 'metric');
      el.append(node('span', label), node('strong', String(value)));
      return el;
    })
  );
  const n = data.notifications;
  const summary = node('p', undefined, 'channel-summary');
  summary.append(node('span',
    `钉钉：${n.status === 'READY' ? '可尝试发送' : n.status === 'NOT_CONFIGURED' ? '未配置，外部报警不可用' : '发送受阻'}；最近接收 ${date(n.lastDeliveredAt)}，当前待发 ${n.currentPending}。`));
  const more = node('details');
  more.open = byId('notification-health').children[1]?.open === true;
  more.append(node('summary', '通知通道与投递详情'), node('p',
    `发送中 ${n.sending}；未知重试 ${n.unknownRetry}；受阻 ${n.blocked}；历史未知 ${n.historicalUnknown}；摘要 ${n.summaries}；最早积压 ${date(n.oldestPendingAt)}；下次尝试 ${date(n.nextAttemptAt)}；连续失败 ${n.failureCount}。通知状态与交易风险分别判断。`));
  if (n.evidence || n.lastFailure) more.append(details('通知故障证据', n.evidence || n.lastFailure));
  byId('notification-health').replaceChildren(summary, more);
}
const exchangeName = id => ({ okx: 'OKX', bitget: 'Bitget' }[id] || id);
const modeName = mode => ({ CONCURRENT: '并发开仓', CONTRACT_FIRST: '合约优先', SPOT_FIRST: '现货优先' }[mode] || mode);
function stateTone(row) {
  if (row.integrityVerified) return 'good';
  if (row.state === 'WAITING_HEDGE') return 'tone-warn';
  if (row.state === 'EXECUTING') return 'tone-active';
  if (['HEDGE_INCOMPLETE', 'FAILED', 'PREFLIGHT_INVALIDATED'].includes(row.state)) return 'tone-bad';
  return '';
}

function select(id) {
  selected = id;
  generation++;
  controller?.abort();
  taskRows = [];
  eventRows = [];
  eventsCursor = null;
  byId('hedge-content').dataset.stale = 'true';
  byId('hedge-message').textContent = `正在读取任务 ${id}；下方为上次快照`;
  window.history.replaceState(
    null,
    '',
    `/?id=${encodeURIComponent(id)}#task-detail`
  );
  byId('task-detail').scrollIntoView({ block: 'start' });
  byId('task-detail').focus({ preventScroll: true });
  return refresh();
}
function renderTasks() {
  byId('hedge-rows').replaceChildren(
    ...taskRows.map((row) => {
      const tr = node('tr'), task = node('td');
      const link = node('button', undefined, 'task-link');
      const base = row.symbol.split('/')[0];
      const coin = node('span', { BTC: '₿', ETH: 'Ξ' }[base] || base.slice(0, 1), 'coin-mark');
      coin.setAttribute('aria-hidden', 'true');
      link.append(coin, node('span', row.symbol));
      link.setAttribute('aria-label', `${row.symbol} · ${row.strategyId}`);
      tr.setAttribute('aria-selected', String(row.strategyId === selected));
      link.addEventListener('click', () => select(row.strategyId));
      const identity = node('p', row.strategyId, 'task-sub');
      identity.setAttribute('title', row.strategyId);
      task.append(link, identity, node('span', modeName(row.mode), 'subline task-mode'));
      const exchanges = node('td');
      exchanges.append(node('span', `现货 ${exchangeName(row.spotExchangeId)}`), node('span', `合约 ${exchangeName(row.contractExchangeId)}`, 'subline'));
      const state = node('td');
      state.append(node('span', states[row.state], `badge ${stateTone(row)}`));
      if (row.currentActions.length) state.append(node('span', row.currentActions.map(a => `${roles[a.role] || ''}${steps[a.step] || a.step}`).join(' / '), 'subline'));
      const fills = node('td', undefined, 'numeric-cell');
      fills.append(node('span', `现货 ${qty(row.quantities.spotBase)} / 合约 ${qty(row.quantities.contractBase)}`), node('span', `未匹配 ${qty(row.quantities.residualBase)}`, 'subline'));
      const integrity = node('td');
      integrity.append(node('span', row.integrityVerified ? '完整性已验证' : row.reportApplicable ? '见对账结论' : '报告缺失 / 不适用', `badge ${row.integrityVerified ? 'good' : ''}`));
      integrity.append(node('span', `报警 ${row.alertCount}`, 'subline'));
      const checked = node('span', `最近检查 ${date(row.lastCheckAt)}`, 'subline check-time');
      integrity.append(checked);
      tr.append(task, exchanges, state, fills, integrity);
      return tr;
    })
  );
  if (!taskRows.length) {
    const row = node('tr'), cell = node('td', '没有符合条件的任务。可调整筛选，或点击“新建对冲”。', 'empty-row');
    cell.setAttribute('colspan', '5'); row.append(cell); byId('hedge-rows').append(row);
  }
  byId('task-result-count').textContent = `已加载 ${taskRows.length} 项`;
  byId('tasks-next').hidden = !tasksCursor;
}
function renderAlerts() {
  byId('hedge-alerts').replaceChildren(
    ...alertRows.map((a) => {
      const el = node(a.secondary ? 'details' : 'article', undefined, `alert ${a.severity === 'CRITICAL' ? 'critical' : 'warning'}${a.secondary ? ' alert-secondary' : ''}`);
      if (a.secondary) el.append(node('summary', `伴随症状：${ruleLabels[a.ruleCode] || a.ruleCode}（展开查看）`));
      const copy = node('div', undefined, 'alert-copy');
      copy.append(node('strong', `${a.secondary ? '伴随症状：' : ''}${a.severity === 'CRITICAL' ? '严重' : '警告'} · ${ruleLabels[a.ruleCode] || a.ruleCode}`));
      copy.append(node('p', `${a.strategyId === null ? '监控服务' : '任务 ' + a.strategyId}；${a.active ? '仍需处理' : '已恢复'}；发生 ${date(a.firstSeenAt)}`));
      el.append(copy);
      if (a.strategyId !== null) {
        const link = node('button', '查看任务');
        link.setAttribute('aria-label', `查看任务 ${a.strategyId}`);
        link.addEventListener('click', () => select(a.strategyId));
        el.append(link);
      }
      el.append(details('异常证据', a.evidence));
      return el;
    })
  );
  if (!alertRows.length)
    byId('hedge-alerts').append(node('p', '当前无已记录活动报警；请同时检查监控与通知健康。'));
  byId('alerts-next').hidden = !alertsCursor;
}
function orderCard(o, unit) {
  const el = node('article', undefined, 'order');
  const snap = o.snapshot;
  const state = progressLabels[o.progress];
  el.append(
    node('h4', `${roles[o.role]} · ${state}`),
    node(
      'p',
      `基础币目标 ${o.request.baseQuantity}${o.request.quoteBudget === undefined ? '' : `；USDT 预算 ${o.request.quoteBudget}`}${o.request.price === undefined ? '' : `；${o.request.timeInForce} 限价 ${o.request.price} USDT`}`
    )
  );
  if (snap) {
    el.append(
      node(
        'p',
        `实际成交 ${snap.filledBaseQuantity} ${unit}；基础币剩余 ${qty(snap.remainingBaseQuantity)} ${unit}；均价 ${qty(snap.averagePrice)} USDT`
      )
    );
    if (snap.quantityBasis === 'quote')
      el.append(
        node(
          'p',
          `报价币预算 ${snap.requestedQuoteQuantity} USDT；已花费 ${snap.filledQuoteQuantity}；未花费 ${snap.remainingQuoteQuantity}。基础币委托 / 剩余未知。`
        )
      );
    el.append(
      node(
        'p',
        `远端更新时间 ${date(snap.updatedAt)}；本地记录 ${date(o.updatedAt)}`
      )
    );
  }
  el.append(
    node(
      'small',
      `client ID：${o.clientOrderId}；exchange ID：${o.exchangeOrderId || '待查回'}`
    )
  );
  if (o.submissionFailureCode) el.append(node('p', o.submissionFailureCode));
  if (o.submission) el.append(details('提交结果证据', o.submission));
  return el;
}
function renderDetail(data) {
  const expandedOrders = new Set();
  function rememberExpanded(element) {
    if (element.open && element.dataset.orderEvidence) expandedOrders.add(element.dataset.orderEvidence);
    for (const child of element.children) rememberExpanded(child);
  }
  rememberExpanded(byId('hedge-legs'));
  byId('hedge-task').textContent = data.symbol;
  byId('hedge-task-meta').textContent = `${modeName(data.mode)} · 任务 ${data.strategyId}`;
  byId('hedge-checked').textContent = date(data.lastCheckAt);
  byId('hedge-state').textContent =
    `${states[data.state]}${data.integrityVerified ? ' · 完整性已验证' : data.state === 'HEDGED' ? ' · 完整性报告缺失 / 不适用' : ''}`;
  byId('hedge-state').className =
    `badge ${stateTone(data)}`;
  byId('hedge-stages').replaceChildren(
    ...data.stages.map((stage) => {
      const el = node(
        'span',
        `${stage.label} · ${stageLabels[stage.status]}`,
        stage.status === 'COMPLETED'
          ? 'stage-complete'
          : stage.status === 'RUNNING'
            ? 'stage-running'
            : ''
      );
      el.setAttribute('title', stage.reason);
      return el;
    })
  );
  byId('hedge-actions').replaceChildren(
    ...data.currentActions.map((a) =>
      node(
        'p',
        `${roles[a.role] || '任务'}：${steps[a.step] || a.step}；开始 ${date(a.startedAt)}；已持续 ${(a.elapsedMs / 1000).toFixed(1)} 秒；最近观测 ${date(a.observedAt)}`
      )
    )
  );
  if (!data.currentActions.length)
    byId('hedge-actions').append(
      node(
        'p',
        data.state === 'WAITING_HEDGE'
          ? '等待既有 GTC 成交；下一步：继续查回该订单'
          : data.state === 'EXECUTING'
            ? '等待下一轮查回既有订单 / 执行调度'
            : '当前无执行动作'
      )
    );
  if (data.guard)
    byId('hedge-actions').append(
      details('执行阻塞（对账通过不能代替守卫恢复）', data.guard)
    );
  byId('hedge-residual-value').textContent = `${qty(data.quantities.residualBase)} ${data.units.base}`;
  byId('hedge-integrity').textContent = data.integrityVerified ? '完整性已验证' : data.reportApplicable ? '见完整对账结论' : '报告缺失 / 不适用';
  byId('hedge-integrity').className = `badge ${data.integrityVerified ? 'good' : ''}`;
  byId('hedge-matching').textContent = `成交匹配率 ${data.quantities.matchingPercent === null ? '待确认 / 不适用' : data.quantities.matchingPercent + '%'}，不是任务完成率`;
  byId('hedge-evidence-time').textContent = `${data.reportApplicable ? '当前适用报告' : '部分 / 历史快照，残差待核实'}；证据时间 ${date(data.report?.completedAt ?? null)}`;
  byId('hedge-target').textContent =
    `${data.orders.length === 0 ? '尚未开始执行；' : ''}目标 ${data.targetBase} ${data.units.base}；实际成交单独展示，可能低于或超过目标。等待 / 状态起点 ${date(data.stateSince)}${data.failureCode ? '；失败原因 ' + data.failureCode : ''}`;
  if (data.preflightFailure)
    byId('hedge-actions').append(
      details('预检失效原因', data.preflightFailure)
    );
  byId('hedge-legs').replaceChildren(
    ...['SPOT', 'CONTRACT'].map((leg) => {
      const el = node('article', undefined, 'leg');
      const head = node('div', undefined, 'leg-head');
      const name = node('div');
      const title = node('h3', undefined, 'leg-name');
      const direction = node('span', leg === 'SPOT' ? '↑' : '↓');
      direction.setAttribute('aria-hidden', 'true');
      title.append(direction, node('span', leg === 'SPOT' ? '现货腿' : '合约腿'));
      name.append(title, node('p', leg === 'SPOT' ? `${exchangeName(data.spotExchangeId)} / 买入` : `${exchangeName(data.contractExchangeId)} / 卖出开空`, 'leg-exchange'));
      head.append(name);
      const filled = node('p', undefined, 'leg-fill');
      filled.append(node('strong', `${qty(leg === 'SPOT' ? data.quantities.spotBase : data.quantities.contractBase)} ${data.units.base}`), node('span', '本腿累计实际成交'));
      el.append(head, filled);
      const orders = data.orders.filter((o) => o.role.startsWith(leg));
      const facts = node('dl', undefined, 'leg-facts');
      for (const order of orders) {
        const role = node('div'), average = node('div');
        role.append(node('dt', roles[order.role]), node('dd', progressLabels[order.progress]));
        average.append(node('dt', '成交均价'), node('dd', `${qty(order.snapshot?.averagePrice ?? null)} USDT`));
        const id = node('div', undefined, 'wide');
        id.append(node('dt', '订单 ID'), node('dd', order.exchangeOrderId || '待查回'));
        facts.append(role, average, id);
      }
      el.append(facts);
      const evidence = node('details');
      evidence.dataset.orderEvidence = `${data.strategyId}:${leg}`;
      evidence.open = expandedOrders.has(evidence.dataset.orderEvidence);
      evidence.append(node('summary', `完整订单证据（${orders.length} 笔）`), ...orders.map(o => orderCard(o, data.units.base)));
      el.append(evidence);
      if (!orders.length) el.append(node('p', '未轮到 / 无需该角色；以实际执行模式和对账为准', 'subline'));
      return el;
    })
  );
  const report = byId('hedge-report');
  report.replaceChildren(
    node(
      'p',
      `本轮${data.reconciliationProgress.running ? '正在检查，已验证 ' + data.reconciliationProgress.currentVerified + ' / ' + data.reconciliationProgress.expected + ' 笔；失败 / 待查证 ' + (data.reconciliationProgress.failedRoles.map((role) => roles[role]).join('、') || '无') : '当前无检查动作'}；上轮已验证 ${data.reconciliationProgress.verified} / ${data.reconciliationProgress.expected} 笔。最近检查 ${date(data.lastCheckAt)}`
    )
  );
  if (data.report) {
    report.append(
      node(
        'p',
        `${data.reportApplicable ? '当前证据适用' : '历史报告不适用'} · ${data.report.complete ? '检查完成' : '待查证 / 未完成'} · ${data.report.result.kind} · ${date(data.report.completedAt)}`
      )
    );
    for (const check of data.report.checks)
      report.append(
        details(
          `${roles[check.role] || '任务'} · ${checkLabels[check.check] || check.check}：${checkStatus[check.status]}`,
          check
        )
      );
  } else
    report.append(
      node(
        'p',
        data.coverage === 'PRE_MONITORING'
          ? '上线前无持久报告，未追认完整性'
          : '尚无完整对账报告'
      )
    );
  byId('hedge-notifications').replaceChildren(
    ...data.notificationHistory.map((n) => {
      const el = node('article', undefined, 'notification');
      el.append(
        node(
          'p',
          `${notificationKinds[n.kind]} · ${notificationStatus[n.status]}${n.supersededBy ? ' · 已汇总替代（不代表已接收）' : ''}`
        ),
        node(
          'p',
          `通知 ${n.id}；尝试 ${n.attemptCount} 次；连续失败 ${n.failureCount}；下次 ${date(n.nextAttemptAt)}`
        ),
        details('冻结消息 / 结果 / 替代关系', n)
      );
      return el;
    })
  );
}
function renderEvents() {
  byId('hedge-events').replaceChildren(
    ...eventRows.map((e) =>
      details(
        `${date(e.recordedAt)} · ${e.source}:${e.id} · ${eventLabels[e.kind] || e.kind}${e.evidence?.step ? ' · ' + (steps[e.evidence.step] || e.evidence.step) : ''}`,
        e.evidence
      )
    )
  );
  byId('events-next').hidden = !eventsCursor;
}
function filters() {
  const q = new URLSearchParams();
  if (byId('state-filter').value) q.set('state', byId('state-filter').value);
  if (byId('alert-filter').value) q.set('hasAlert', byId('alert-filter').value);
  if (byId('hedge-search').value) q.set('query', byId('hedge-search').value);
  return q;
}
async function refresh(page) {
  if (disposed || document.hidden) return;
  if (inFlight) {
    queued = true;
    return;
  }
  inFlight = true;
  queued = false;
  if (refreshTimer !== null) clearTimeout(refreshTimer);
  refreshTimer = null;
  const epoch = generation,
    chosen = selected;
  controller = new AbortController();
  const local = controller;
  let deadline;
  const check = () => {
    if (
      epoch !== generation ||
      local.signal.aborted ||
      disposed ||
      document.hidden
    )
      throw new Error('PAUSED_REQUEST');
  };
  const get = async (path) => {
    check();
    const r = await fetch(path, { signal: local.signal, cache: 'no-store' });
    const data = await r.json();
    check();
    if (!r.ok)
      throw new Error(
        `HTTP ${r.status}：${data.error?.message || data.message || data.reason || '监控请求失败'}`
      );
    return data;
  };
  try {
    const work = (async () => {
      const q = filters();
      if (page === 'tasks' && tasksCursor) q.set('cursor', tasksCursor);
      const list = validateList(
        await get('/api/hedges/monitoring?' + q.toString())
      );
      const alerts = validateAlerts(
        await get(
          '/api/hedges/alerts?active=true' +
            (page === 'alerts' && alertsCursor
              ? '&cursor=' + encodeURIComponent(alertsCursor)
              : '')
        )
      );
      const id = chosen || list.items[0]?.strategyId || '';
      const detail = id
        ? validateDetail(
            await get(`/api/hedges/${encodeURIComponent(id)}/monitoring`)
          )
        : null;
      const timeline = id
        ? validateEvents(
            await get(
              `/api/hedges/${encodeURIComponent(id)}/events` +
                (page === 'events' && eventsCursor
                  ? '?cursor=' + encodeURIComponent(eventsCursor)
                  : '')
            )
          )
        : null;
      return { list, alerts, id, detail, timeline };
    })();
    const timeout = new Promise((_, reject) => {
      deadline = setTimeout(() => {
        local.abort();
        reject(new Error('监控请求超过 10 秒（含响应读取）'));
      }, 10000);
    });
    const result = await Promise.race([work, timeout]);
    check();
    selected = result.id;
    taskRows =
      page === 'tasks'
        ? [
            ...taskRows,
            ...result.list.items.filter(
              (r) => !taskRows.some((old) => old.strategyId === r.strategyId)
            )
          ]
        : result.list.items;
    alertRows =
      page === 'alerts'
        ? [
            ...alertRows,
            ...result.alerts.items.filter(
              (a) => !alertRows.some((old) => old.id === a.id)
            )
          ]
        : result.alerts.items;
    tasksCursor = result.list.nextCursor;
    alertsCursor = result.alerts.nextCursor;
    eventsCursor = result.timeline?.nextCursor ?? null;
    eventRows =
      page === 'events'
        ? [
            ...eventRows,
            ...result.timeline.items.filter(
              (e) =>
                !eventRows.some(
                  (old) => old.source === e.source && old.id === e.id
                )
            )
          ]
        : (result.timeline?.items ?? []);
    renderSummary(result.list);
    renderAlerts();
    renderTasks();
    if (result.detail) renderDetail(result.detail);
    renderEvents();
    lastAt = result.list.generatedAt;
    const degraded =
      result.list.health.status !== 'READY' ||
      (result.detail && result.detail.health.status !== 'READY');
    byId('hedge-content').dataset.stale = String(!!degraded);
    byId('hedge-age').textContent =
      `${degraded ? '监控降级，数据可靠性受限；' : ''}最近获取 ${date(lastAt)}`;
    byId('hedge-message').textContent = degraded
      ? `监控故障：${JSON.stringify(result.list.health.evidence || result.detail?.health.evidence)}`
      : '';
  } catch (error) {
    if (epoch === generation && !document.hidden && !disposed) {
      byId('hedge-content').dataset.stale = 'true';
      byId('hedge-age').textContent =
        `数据已过期 · 最后可信获取 ${date(lastAt)}`;
      byId('hedge-message').textContent = error.message;
    }
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    if (controller === local) controller = null;
    inFlight = false;
    if (!disposed && !document.hidden) {
      if (queued) {
        queued = false;
        void refresh();
      } else
        refreshTimer = setTimeout(() => {
          void refresh();
        }, 5000);
    }
  }
}
byId('hedge-refresh').addEventListener('click', () => refresh());
byId('tasks-next').addEventListener('click', () => refresh('tasks'));
byId('events-next').addEventListener('click', () => refresh('events'));
byId('alerts-next').addEventListener('click', () => refresh('alerts'));
byId('hedge-filter').addEventListener('submit', (event) => {
  event.preventDefault();
  generation++;
  controller?.abort();
  tasksCursor = null;
  void refresh();
});
document.addEventListener('visibilitychange', () => {
  generation++;
  controller?.abort();
  if (refreshTimer !== null) clearTimeout(refreshTimer);
  refreshTimer = null;
  if (!document.hidden) void refresh();
});
window.addEventListener('pagehide', () => {
  disposed = true;
  generation++;
  controller?.abort();
  if (refreshTimer !== null) clearTimeout(refreshTimer);
});
window.addEventListener('pageshow', () => {
  if (!disposed) return;
  disposed = false;
  void refresh();
});
window.tradeOpsMonitoring = { select };
void refresh();

})();

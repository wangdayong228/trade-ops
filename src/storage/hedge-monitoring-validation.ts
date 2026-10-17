import type {
  MonitoringSnapshot,
  HedgeAlert,
  OutboxNotification
} from '../monitoring/hedge-monitoring-types.js';
import { projectQuantities } from '../monitoring/hedge-monitoring-projection.js';
const states = [
  'PENDING_CONFIRMATION',
  'PREFLIGHT_INVALIDATED',
  'EXECUTING',
  'WAITING_HEDGE',
  'HEDGED',
  'FAILED',
  'HEDGE_INCOMPLETE'
];
function requireValue(
  pass: boolean,
  context: string,
  expected: string,
  actual: unknown
): void {
  if (!pass)
    throw new Error(
      `${context}: expected ${expected}; actual ${actual === null ? 'null' : typeof actual === 'object' ? JSON.stringify(actual) : String(actual)}`
    );
}
function text(value: unknown, context: string): void {
  requireValue(
    typeof value === 'string' && value.length > 0,
    context,
    'nonempty string',
    value
  );
}
function time(value: unknown, context: string, nullable = false): void {
  if (nullable && value === null) return;
  requireValue(
    typeof value === 'string' &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value,
    context,
    'UTC ISO timestamp',
    value
  );
}
function integer(value: unknown, context: string): void {
  requireValue(
    Number.isSafeInteger(value) && Number(value) >= 0,
    context,
    'nonnegative safe integer',
    value
  );
}
function record(value: unknown, context: string): void {
  requireValue(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    context,
    'object',
    value
  );
}
export function validateMonitoringSnapshot(
  value: MonitoringSnapshot,
  id: string
): MonitoringSnapshot {
  const c = `monitoring snapshot ${id}`;
  record(value, c);
  requireValue(
    value.strategyId === id,
    c + '.strategyId',
    id,
    value.strategyId
  );
  for (const key of ['observedAt', 'lastProgressAt'] as const)
    time(value[key], c + '.' + key);
  for (const key of [
    'lastCompleteCheckAt',
    'blockedSince',
    'waitingSince'
  ] as const)
    time(value[key], c + '.' + key, true);
  requireValue(
    ['CURRENT', 'GAP', 'PRE_MONITORING'].includes(value.coverage),
    c + '.coverage',
    'known coverage',
    value.coverage
  );
  requireValue(
    typeof value.progressRevision === 'string',
    c + '.progressRevision',
    'revision string',
    value.progressRevision
  );
  requireValue(
    Array.isArray(value.actions),
    c + '.actions',
    'action array',
    value.actions
  );
  for (const action of value.actions) {
    text(action.id, c + '.action.id');
    text(action.step, c + '.action.step');
    time(action.startedAt, c + '.action.startedAt');
    time(action.observedAt, c + '.action.observedAt');
  }
  if (value.guard !== null) {
    record(value.guard, c + '.guard');
    time(value.guard.since, c + '.guard.since');
    text(value.guard.step, c + '.guard.step');
  }
  if (value.report !== null) {
    const r = value.report;
    record(r, c + '.report');
    text(r.id, c + '.report.id');
    requireValue(
      r.strategyId === id,
      c + '.report.strategyId',
      id,
      r.strategyId
    );
    requireValue(
      states.includes(r.strategyState),
      c + '.report.state',
      'known state',
      r.strategyState
    );
    time(r.startedAt, c + '.report.startedAt');
    time(r.completedAt, c + '.report.completedAt');
    requireValue(
      typeof r.evidenceRevision === 'string' &&
        /^[a-f0-9]{64}$/.test(r.evidenceRevision),
      c + '.report.evidenceRevision',
      'SHA256 evidence revision',
      r.evidenceRevision
    );
    requireValue(
      typeof r.complete === 'boolean',
      c + '.report.complete',
      'boolean',
      r.complete
    );
    requireValue(
      Array.isArray(r.checks),
      c + '.report.checks',
      'array',
      r.checks
    );
    for (const check of r.checks) {
      record(check, c + '.check');
      text(check.check, c + '.check.name');
      requireValue(
        ['PASSED', 'FAILED', 'NOT_RUN', 'NOT_APPLICABLE'].includes(
          check.status
        ),
        c + '.check.status',
        'known status',
        check.status
      );
    }
    record(r.result, c + '.result');
    requireValue(
      [
        'written',
        'observed_state',
        'pending',
        'waiting_gtc',
        'awaiting_market_submission',
        'need_gtc'
      ].includes(r.result.kind),
      c + '.result.kind',
      'known result',
      r.result.kind
    );
    if (r.complete) {
      const required = [
        'roleTopology',
        'orderIdentity',
        'snapshotPersistence',
        'quantityConservation',
        'orderStatus',
        'residualExplanation',
        'stateWrite'
      ];
      requireValue(
        required.every((name) =>
          r.checks.some((check) => check.check === name)
        ) &&
          r.checks.every(
            (check) =>
              check.status === 'PASSED' || check.status === 'NOT_APPLICABLE'
          ) &&
          r.result.kind !== 'observed_state' &&
          r.result.kind !== 'pending',
        c + '.complete',
        'all seven check categories without failed/unexecuted checks',
        r.checks
      );
    }
    record(r.quantities, c + '.quantities');
    const expected = projectQuantities(
      r.quantities.spotBase,
      r.quantities.contractBase,
      r.complete || r.quantitiesVerified === true
    );
    requireValue(
      JSON.stringify(expected) === JSON.stringify(r.quantities),
      c + '.quantities',
      'consistent exact quantity projection',
      r.quantities
    );
  }
  return value;
}
export function validateHedgeAlert(value: HedgeAlert): HedgeAlert {
  record(value, 'hedge alert');
  text(value.id, 'alert.id');
  text(value.key, 'alert.key');
  text(value.ruleCode, 'alert.ruleCode');
  requireValue(
    typeof value.active === 'boolean',
    'alert.active',
    'boolean',
    value.active
  );
  requireValue(
    ['WARNING', 'CRITICAL'].includes(value.severity) &&
      ['WARNING', 'CRITICAL'].includes(value.highestSeverity),
    'alert.severity',
    'known severity',
    value.severity
  );
  time(value.firstSeenAt, 'alert.firstSeenAt');
  time(value.updatedAt, 'alert.updatedAt');
  time(value.recoveredAt, 'alert.recoveredAt', true);
  time(value.lastDeliveredAt, 'alert.lastDeliveredAt', true);
  integer(value.revision, 'alert.revision');
  return value;
}
export function validateOutbox(value: OutboxNotification): OutboxNotification {
  record(value, 'notification');
  for (const key of ['id', 'alertId', 'retryChainId'] as const)
    text(value[key], 'notification.' + key);
  requireValue(
    ['PENDING', 'SENDING', 'DELIVERED', 'UNKNOWN', 'BLOCKED'].includes(
      value.status
    ),
    'notification.status',
    'known status',
    value.status
  );
  for (const key of [
    'sequence',
    'alertRevision',
    'attemptCount',
    'failureCount'
  ] as const)
    integer(value[key], 'notification.' + key);
  for (const key of ['firstPendingAt', 'nextAttemptAt'] as const)
    time(value[key], 'notification.' + key);
  for (const key of ['lastAttemptAt', 'completedAt', 'cooldownUntil'] as const)
    time(value[key], 'notification.' + key, true);
  record(value.frozenPayload, 'notification.payload');
  text(value.frozenPayload.title, 'notification.title');
  text(value.frozenPayload.text, 'notification.text');
  requireValue(
    typeof value.frozenPayload.atAll === 'boolean',
    'notification.atAll',
    'boolean',
    value.frozenPayload.atAll
  );
  requireValue(
    Array.isArray(value.covers),
    'notification.covers',
    'array',
    value.covers
  );
  if (value.status === 'SENDING')
    text(value.attemptId, 'notification.attemptId');
  return value;
}

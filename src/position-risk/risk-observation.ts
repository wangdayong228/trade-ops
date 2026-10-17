import { Decimal } from 'decimal.js';
import { normalizeBitgetReads } from './bitget-risk-source.js';
import { normalizeOkxReads } from './okx-risk-source.js';
export type RiskExchangeId = 'bitget' | 'okx';
export type RiskPart = 'settings' | 'positions' | 'pools' | 'adl';
export type MetricState = 'VALID' | 'UNAVAILABLE' | 'NOT_APPLICABLE' | 'UNSUPPORTED' | 'INVALID';
export const RISK_RULES = ['BITGET_ISOLATED_MARGIN', 'OKX_MARGIN', 'LIQUIDATION', 'BITGET_ADL', 'OKX_ADL'] as const;
export type RiskRuleId = typeof RISK_RULES[number];
export interface ReadContext { generation: number; signal: AbortSignal; deadlineMonoMs: number }
export interface RawRiskRead {
  exchangeId: RiskExchangeId; accountAlias: string; part: RiskPart;
  generation: number; startedAtMs: number; finishedAtMs: number; response: unknown;
  failure?: string;
}
export interface RiskMetric {
  ruleId: RiskRuleId; state: MetricState; rawValue: string | null; sourceField: string;
  unit: 'ratio' | 'rank' | 'level'; observedAtMs: number; reason: string | null;
  requestStartedAtMs: number; requestFinishedAtMs: number; remoteUpdatedAtMs: number | null;
}
export interface RiskSubject {
  key: string; scope: 'POOL' | 'POSITION'; exchangeId: RiskExchangeId; accountAlias: string;
  product: string; symbol: string | null; marginCoin: string; mode: string;
  side: 'long' | 'short' | null; quantity: string | null; quantityUnit: 'base' | 'contracts' | null;
  markPrice: string | null; liquidationPrice: string | null; metrics: readonly RiskMetric[];
}
export interface RiskObservation {
  exchangeId: RiskExchangeId; accountAlias: string; generation: number; observedAtMs: number;
  accountMode: string | null;
  completePositions: boolean; subjects: readonly RiskSubject[];
  sourceStates: readonly {part: RiskPart; state: MetricState; lastSuccessAtMs: number | null; reason: string | null}[];
}
export function normalizeRiskReads(reads: readonly RawRiskRead[]): RiskObservation {
  const first = reads[0];
  if (!first) throw new Error('风险观察来源检查失败：期望至少一个读取，实际 0');
  const seen = new Set<RiskPart>();
  for (const read of reads) {
    if (read.exchangeId !== first.exchangeId || read.accountAlias !== first.accountAlias) throw new Error('风险观察账户检查失败：读取必须属于相同交易所和账户');
    if (read.generation !== first.generation) throw new Error(`风险观察轮次检查失败：期望 ${first.generation}，实际 ${read.generation}`);
    if (seen.has(read.part)) throw new Error(`风险观察来源检查失败：${read.part} 重复`);
    if (!Number.isSafeInteger(read.generation) || read.generation < 1 || !Number.isFinite(read.startedAtMs) || !Number.isFinite(read.finishedAtMs) || read.finishedAtMs < read.startedAtMs) throw new Error(`风险观察时间检查失败：${read.part} 的轮次或请求时间无效`);
    seen.add(read.part);
  }
  const observedAtMs = Math.max(...reads.map(r => r.finishedAtMs));
  const span = observedAtMs - Math.min(...reads.map(r => r.startedAtMs));
  if (span > 15_000) throw new Error(`风险观察跨度检查失败：期望 <=15000ms，实际 ${span}ms`);
  const normalized = first.exchangeId === 'bitget' ? normalizeBitgetReads(reads) : normalizeOkxReads(reads);
  return {exchangeId:first.exchangeId, accountAlias:first.accountAlias, generation:first.generation, observedAtMs, ...normalized};
}

export type NormalizedRisk = Pick<RiskObservation, 'completePositions'|'subjects'|'sourceStates'|'accountMode'>;
export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
export function decimalText(value: unknown): string | null {
  return typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) && new Decimal(value).isFinite() ? value : null;
}
export function sourceRows(read: RawRiskRead | undefined): Record<string, unknown>[] | null {
  if (!read || read.failure) return null;
  const envelope = record(read.response);
  if (!envelope || envelope.code !== (read.exchangeId === 'bitget' ? '00000' : '0') || !Array.isArray(envelope.data)) return null;
  if (envelope.hasMore === true || ['nextPage','nextCursor','cursor','endId'].some(k => envelope[k] !== undefined && envelope[k] !== '' && envelope[k] !== null)) return null;
  if (envelope.data.some(row => !record(row))) return null;
  return envelope.data as Record<string, unknown>[];
}
export function metric(read: RawRiskRead | undefined, ruleId: RiskRuleId, sourceField: string, value: unknown, unit: RiskMetric['unit'], options: {state?: MetricState; reason?: string; remoteTime?: unknown} = {}): RiskMetric {
  const rawValue = decimalText(value);
  const state = options.state ?? (rawValue !== null ? 'VALID' : value === undefined || value === null || value === '' ? 'UNAVAILABLE' : 'INVALID');
  const remote = decimalText(options.remoteTime);
  return {ruleId, state, rawValue, sourceField, unit,
    reason: options.reason ?? (state === 'VALID' ? null : `${sourceField} 检查失败：期望有限十进制字符串，实际 ${typeof value === 'string' ? JSON.stringify(value) : typeof value}`),
    observedAtMs:read?.finishedAtMs ?? 0, requestStartedAtMs:read?.startedAtMs ?? 0, requestFinishedAtMs:read?.finishedAtMs ?? 0,
    remoteUpdatedAtMs:remote !== null && Number.isSafeInteger(Number(remote)) && Number(remote) >= 0 ? Number(remote) : null};
}
export function sourceState(read: RawRiskRead | undefined, part: RiskPart): RiskObservation['sourceStates'][number] {
  const valid = sourceRows(read) !== null;
  return {part, state:valid ? 'VALID' : 'UNAVAILABLE', lastSuccessAtMs:valid ? read!.finishedAtMs : null,
    reason:valid ? null : read?.failure ?? `${part} 响应检查失败：期望成功且完整的 data 数组`};
}
export function subjectKey(parts: readonly (string|null)[]): string { return JSON.stringify(parts); }

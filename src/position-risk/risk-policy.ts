import type { RiskRuleId } from './risk-observation.js';
export type RiskSeverity = 'WARNING' | 'CRITICAL';
export interface RiskThresholds { warning: string; critical: string; downgrade: string; clear: string }
export interface RiskPolicy { version: string; rules: Readonly<Record<RiskRuleId, RiskThresholds>> }
export const DEFAULT_RISK_POLICY: RiskPolicy = {
  version: 'defaults', rules: {
    BITGET_ISOLATED_MARGIN: {warning:'0.80',critical:'0.95',downgrade:'0.90',clear:'0.75'},
    OKX_MARGIN: {warning:'1.50',critical:'1.20',downgrade:'1.30',clear:'1.70'},
    LIQUIDATION: {warning:'0.90',critical:'0.97',downgrade:'0.95',clear:'0.88'},
    BITGET_ADL: {warning:'0.80',critical:'0.95',downgrade:'0.90',clear:'0.75'},
    OKX_ADL: {warning:'4',critical:'5',downgrade:'3',clear:'2'}
  }
};

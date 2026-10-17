import type { RawRiskRead, ReadContext, RiskExchangeId, RiskPart } from './risk-observation.js';
export interface PositionRiskSource {
  readonly exchangeId: RiskExchangeId;
  readonly accountAlias: string;
  read(part: RiskPart, context: ReadContext): Promise<RawRiskRead>;
}

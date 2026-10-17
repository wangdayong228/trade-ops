import type { FastifyInstance, FastifyReply, FastifyRequest, FastifySchema } from 'fastify';
import { calculateLoopProgress, type HedgeLoopInput } from '../domain/hedge-loop.js';
import { createTradeOpsError, type ErrorDetail, type TradeOpsError } from '../errors/trade-ops-error.js';
import type { HedgeLoopRepository } from '../storage/hedge-loop-repository.js';
import type { StrategyOrderRecord, StrategyRecord } from '../storage/strategy-repository.js';
import { hedgedBaseQuantity } from '../strategy/hedge-loop-evidence.js';
import type { HedgeLoopService } from '../strategy/hedge-loop-service.js';
import type { PreflightResult } from '../strategy/preflight-service.js';
import type { PublicErrorDetail } from './public-error.js';

export interface HedgeLoopRouteBoundaries {
  readonly idParamsSchema: FastifySchema['params'];
  readonly confirmBodySchema: FastifySchema['body'];
  readonly publicPreflight: (preflight: Readonly<PreflightResult>) => Record<string, unknown>;
  readonly publicDetail: (strategy: Readonly<StrategyRecord>, orders: readonly StrategyOrderRecord[]) => Record<string, unknown>;
  readonly projectPersistedFailure: (failure: Readonly<ErrorDetail> | null) => PublicErrorDetail | null;
  readonly trustedFailure: (error: unknown) => TradeOpsError | undefined;
  readonly operationFailure: (operation: string, error: unknown) => TradeOpsError;
  readonly sendHttpError: (request: FastifyRequest, reply: FastifyReply, status: number, failure: TradeOpsError,
    options?: { readonly logDetail?: boolean; readonly fullLogMessage?: boolean }) => FastifyReply;
  readonly queueAdvance: (loopId: string) => void;
}

const QUANTITY_SCHEMA = {
  type: 'string', minLength: 1, maxLength: 256,
  pattern: '^(?=.*[1-9])(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?$'
} as const;
const EXCHANGE_SCHEMA = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[a-z0-9-]+$' } as const;
const LOOP_INPUT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['spotExchangeId', 'contractExchangeId', 'symbol', 'mode', 'totalBaseQuantity', 'batchBaseQuantity'],
  properties: {
    spotExchangeId: EXCHANGE_SCHEMA, contractExchangeId: EXCHANGE_SCHEMA,
    symbol: { type: 'string', minLength: 6, maxLength: 64, pattern: '^[A-Z0-9]+/USDT$' },
    mode: { type: 'string', enum: ['CONCURRENT', 'CONTRACT_FIRST', 'SPOT_FIRST'] },
    totalBaseQuantity: QUANTITY_SCHEMA, batchBaseQuantity: QUANTITY_SCHEMA
  }
} as const;

function publicInput(input: Readonly<HedgeLoopInput>): HedgeLoopInput {
  return {
    spotExchangeId: input.spotExchangeId, contractExchangeId: input.contractExchangeId,
    symbol: input.symbol, mode: input.mode,
    totalBaseQuantity: input.totalBaseQuantity, batchBaseQuantity: input.batchBaseQuantity
  };
}

function errorStatus(error: TradeOpsError, operation: 'preflight' | 'confirmation' | 'status'): number {
  const code = error.detail.code;
  if (code === 'HEDGE_LOOP_SHUTTING_DOWN') return 503;
  if (code === 'HEDGE_LOOP_NOT_FOUND') return 404;
  if (code === 'REQUEST_FORBIDDEN') return 403;
  if (code === 'REQUEST_BODY_INVALID' || code === 'REQUEST_FIELD_INVALID'
    || code === 'QUANTITY_INVALID' || code === 'QUANTITY_OUT_OF_RANGE') return 400;
  if (code.startsWith('STORAGE_') || code === 'REQUEST_OPERATION_FAILED') return 500;
  if (code === 'HEDGE_LOOP_OPERATION_BUSY' || code === 'HEDGE_LOOP_STATE_MISMATCH'
    || code === 'STRATEGY_OPERATION_BUSY') return 409;
  return operation === 'preflight' ? 422 : operation === 'confirmation' ? 409 : 500;
}

export function registerHedgeLoopRoutes(
  app: FastifyInstance,
  dependencies: { readonly service: HedgeLoopService; readonly repository: HedgeLoopRepository },
  boundaries: HedgeLoopRouteBoundaries
): void {
  function sendFailure(request: FastifyRequest, reply: FastifyReply, error: unknown,
    operation: 'preflight' | 'confirmation' | 'status'): FastifyReply {
    const trusted = boundaries.trustedFailure(error);
    return boundaries.sendHttpError(request, reply, trusted === undefined ? 500 : errorStatus(trusted, operation),
      trusted ?? boundaries.operationFailure(`hedge loop ${operation}`, error),
      { logDetail: true, fullLogMessage: trusted === undefined });
  }

  app.post('/api/hedge-loops/preflight', { schema: { body: LOOP_INPUT_SCHEMA } }, async (request, reply) => {
    try {
      const snapshot = await dependencies.service.create(request.body);
      return reply.status(201).send({ id: snapshot.loop.id, state: snapshot.loop.state,
        input: publicInput(snapshot.loop.input), preflight: boundaries.publicPreflight(snapshot.loop.initialPreflight) });
    } catch (error) {
      return sendFailure(request, reply, error, 'preflight');
    }
  });

  app.post<{ Params: { id: string }; Body: { riskAcknowledged: true } }>(
    '/api/hedge-loops/:id/confirm',
    { schema: { params: boundaries.idParamsSchema, body: boundaries.confirmBodySchema } },
    async (request, reply) => {
      try {
        await dependencies.service.confirm(request.params.id);
        boundaries.queueAdvance(request.params.id);
        return reply.status(202).send({ accepted: true });
      } catch (error) {
        return sendFailure(request, reply, error, 'confirmation');
      }
    }
  );

  app.get<{ Params: { id: string } }>('/api/hedge-loops/:id',
    { schema: { params: boundaries.idParamsSchema } }, async (request, reply) => {
      try {
        const snapshot = dependencies.repository.getLoop(request.params.id);
        const { loop, batches } = snapshot;
        const latest = batches.at(-1);
        if (latest === undefined) {
          throw createTradeOpsError({ code: 'STORAGE_RECORD_INVALID', phase: 'storage',
            subject: { type: 'hedge-loop', loopId: loop.id, field: 'batches' },
            expected: 'at least one associated batch', actual: 'no batches' });
        }
        const completed = batches.filter(batch => batch.strategy.state === 'HEDGED')
          .map(batch => hedgedBaseQuantity(batch.strategy, batch.orders));
        return {
          loop: { id: loop.id, state: loop.state, input: publicInput(loop.input), confirmedAt: loop.confirmedAt,
            createdAt: loop.createdAt, updatedAt: loop.updatedAt, issue: boundaries.projectPersistedFailure(loop.issue) },
          progress: calculateLoopProgress(loop.input.totalBaseQuantity, loop.input.batchBaseQuantity, completed),
          latestBatch: { batchNumber: latest.batchNumber, ...boundaries.publicDetail(latest.strategy, latest.orders) }
        };
      } catch (error) {
        return sendFailure(request, reply, error, 'status');
      }
    });
}

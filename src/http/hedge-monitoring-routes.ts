import type { FastifyInstance } from 'fastify';
import type { HedgeMonitoring } from '../monitoring/hedge-monitoring.js';
import type { MonitoringQuery } from '../monitoring/hedge-monitoring-read-model.js';
import { createTradeOpsError } from '../errors/trade-ops-error.js';
export function registerHedgeMonitoringRoutes(
  app: FastifyInstance,
  monitoring?: HedgeMonitoring
): void {
  const routes = [
    [
      '/api/hedges/monitoring',
      (id: string, q: MonitoringQuery) => monitoring!.list(q)
    ],
    [
      '/api/hedges/alerts',
      (id: string, q: MonitoringQuery) => monitoring!.alerts(q)
    ],
    [
      '/api/hedges/:id/monitoring',
      (id: string, q: MonitoringQuery) => {
        if (Object.keys(q).length)
          throw invalid('query', 'no detail query parameters');
        return monitoring!.detail(id);
      }
    ],
    [
      '/api/hedges/:id/events',
      (id: string, q: MonitoringQuery) => monitoring!.events(id, q)
    ]
  ] as const;
  for (const [url, read] of routes)
    app.get<{ Params: { id?: string }; Querystring: MonitoringQuery }>(
      url,
      async (request, reply) => {
        if (!monitoring)
          return reply
            .code(503)
            .send({ status: 'unavailable', reason: '对冲监控未配置' });
        const id = request.params.id ?? '';
        if (url.includes(':id') && !/^[A-Za-z0-9_-]{1,128}$/.test(id))
          throw invalid('id', 'bounded strategy identifier');
        return read(id, request.query);
      }
    );
}
function invalid(field: string, expected: string) {
  return createTradeOpsError({
    code: 'REQUEST_FIELD_INVALID',
    phase: 'request',
    subject: { type: 'request', field },
    expected,
    actual: 'invalid monitoring parameter'
  });
}

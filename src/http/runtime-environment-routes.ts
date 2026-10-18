import type { FastifyInstance } from 'fastify';
import type { RuntimeIdentity } from '../config/exchange-environment.js';
export interface PublicRuntimeEnvironment extends RuntimeIdentity {
  readonly fundingRateSyncEnabled: boolean;
  readonly externalNotificationsEnabled: boolean;
}
export function registerRuntimeEnvironmentRoutes(app: FastifyInstance, identity?: PublicRuntimeEnvironment): void {
  const snapshot = identity === undefined ? undefined : Object.freeze({
    environment: identity.environment,
    accountAliases: Object.freeze({ bitget: identity.accountAliases.bitget, okx: identity.accountAliases.okx }),
    fundingRateSyncEnabled: identity.fundingRateSyncEnabled,
    externalNotificationsEnabled: identity.externalNotificationsEnabled
  });
  app.get('/api/runtime-environment', async (_request, reply) => snapshot ?? reply.code(503).send({ status: 'unknown', reason: 'runtime environment provider is not configured' }));
}

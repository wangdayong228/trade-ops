import { join } from 'node:path';
import { runDemo } from '../demo-main.js';
import { isEntrypoint, type RunOptions, type ServiceComposition, type StartedService } from '../main.js';
import { CcxtExchangeGateway, createConfiguredCcxtExchange } from '../exchanges/ccxt-exchange-gateway.js';
import { configuredSecretValues, redactText } from '../logging/logger.js';
import { check, object } from './config.js';
import { createSubmissionTransport } from './evidence.js';
import { DemoObserver } from './observer.js';
import { assertPortAvailable } from './process.js';
import type { LocalCase } from './accounting.js';

export async function startDemoTestChild(options: { gatewayFactory?: RunOptions['gatewayFactory']; observer?: DemoObserver; monitorIntervalMs?: number } = {}): Promise<void> {
  check(process.connected && process.send !== undefined, 'test child IPC', 'parent IPC channel', 'missing');
  const directory = process.argv[2], port = Number(process.argv[3]);
  check(directory && directory.startsWith('/') && Number.isInteger(port), 'test child arguments', 'absolute run directory and port', 'missing-or-invalid');
  let service: StartedService<ServiceComposition> | undefined, stopping = false;
  const send = (value: unknown) => { if (process.connected) process.send!(value); };
  const errorText = (error: unknown) => redactText(error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error), configuredSecretValues(process.env));
  const stop = async () => {
    stopping = true; service?.composition.hedgeLoopService.beginShutdown();
    if (!service) return;
    try { await service.shutdown(); process.exitCode = 0; }
    catch (error) { send({ type: 'fatal', error: errorText(error) }); process.exitCode = 1; }
    finally { if (process.connected) process.disconnect?.(); }
  };
  process.once('disconnect', () => { void stop(); });
  try {
    await assertPortAvailable(port);
    if (stopping) return;
    const gatewayFactory: NonNullable<RunOptions['gatewayFactory']> = options.gatewayFactory ?? ((id, _credentials, env) => new CcxtExchangeGateway(id, createConfiguredCcxtExchange(id, env, createSubmissionTransport(id, join(directory, 'submissions.jsonl'), fetch, () => !stopping && process.connected)), env));
    service = await runDemo({ env: process.env, logger: false, gatewayFactory });
    if (stopping) { await stop(); return; }
    // Offline process fixtures can accelerate the same recovery loop; the live entrypoint
    // supplies no override and retains the application's normal interval.
    if (options.monitorIntervalMs !== undefined) { await service.composition.monitor.stop(); service.composition.monitor.start(options.monitorIntervalMs); }
    const observer = options.observer ?? DemoObserver.fromEnvironment(process.env);
    const local = (id: string): LocalCase => {
      const strategy = service!.composition.repository.getStrategy(id);
      return { id, state: strategy.state, completedAt: strategy.updatedAt, spotMarket: strategy.preflight.spotMarket, contractMarket: strategy.preflight.contractMarket, orders: service!.composition.repository.listOrders(id) };
    };
    process.on('message', (message: unknown) => {
      void (async () => {
        const request = object(message, 'IPC request');
        check(Number.isSafeInteger(request.id), 'IPC request ID', 'integer', request.id);
        const params = object(request.params, 'IPC params');
        check(!stopping, 'test child admission', 'active parent', 'stopping');
        let value: unknown;
        switch (request.operation) {
          case 'identity': value = { ...service!.composition.config.identity, databasePath: service!.composition.config.databasePath }; break;
          case 'local': value = local(String(params.id)); break;
          case 'loop': {
            const snapshot = service!.composition.repository.getLoop(String(params.id));
            value = { id: snapshot.loop.id, state: snapshot.loop.state, batches: snapshot.batches.map(b => ({ batchNumber: b.batchNumber, ...local(b.strategy.id) })) }; break;
          }
          case 'observe': value = await observer.observeOrders(local(String(params.id))); break;
          case 'baseline': value = await observer.baseline(String(params.symbol)); break;
          case 'finalize': {
            check(typeof params.since === 'number' && Array.isArray(params.knownOrderIds), 'finalize params', 'since and known order IDs', 'missing-or-invalid');
            value = await observer.finalize(String(params.symbol), params.since, params.knownOrderIds as string[]); break;
          }
          default: throw new Error(`IPC operation check failed: expected registered read operation; actual ${String(request.operation)}`);
        }
        send({ type: 'reply', id: request.id, value });
      })().catch(error => send({ type: 'reply', id: typeof message === 'object' && message !== null ? (message as { id?: unknown }).id : null, error: errorText(error) }));
    });
    send({ type: 'ready' });
  } catch (error) {
    send({ type: 'fatal', error: errorText(error) });
    await stop(); process.exitCode = 1;
    if (process.connected) process.disconnect?.();
  }
}
if (isEntrypoint(import.meta.url, process.argv[1])) void startDemoTestChild();

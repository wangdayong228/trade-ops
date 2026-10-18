import { resolveDemoRuntimeEnvironment } from './config/exchange-environment.js';
import { run, isEntrypoint, type RunOptions, type StartedService, type ServiceComposition } from './main.js';
import { configuredSecretValues, createAppLogger, createOperationalLog } from './logging/logger.js';

export function runDemo(options: RunOptions = {}): Promise<StartedService<ServiceComposition>> {
  const env = resolveDemoRuntimeEnvironment(options.env ?? process.env);
  return run({ ...options, env });
}

if (isEntrypoint(import.meta.url, process.argv[1])) {
  const logger = createAppLogger();
  const operations = createOperationalLog(logger, () => configuredSecretValues(process.env));
  void Promise.resolve().then(() => runDemo({ loggerInstance: logger, operationalLog: operations })).catch(error => {
    process.exitCode = 1;
    operations.fatal('demo_startup_failed', error);
  });
}

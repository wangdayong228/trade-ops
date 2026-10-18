import pino, { type DestinationStream, type Logger } from 'pino';
import {
  redactEvidenceText,
  type ErrorEvidence
} from '../errors/error-evidence.js';
import {
  projectErrorEvidence,
  projectTradeOpsError,
  type ErrorDetail,
  type TradeOpsError
} from '../errors/trade-ops-error.js';

export const LOGGER_REDACT_PATHS: readonly string[] = [
  'req.url',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.body.apiKey',
  'req.body.secret',
  'req.body.password',
  'req.body.signature',
  'req.body.credentials.apiKey',
  'req.body.credentials.secret',
  'req.body.credentials.password',
  'req.body.credentials.signature',
  'req.body.auth.apiKey',
  'req.body.auth.secret',
  'req.body.auth.password',
  'req.body.auth.signature'
];

const CREDENTIAL_KEYS = [
  'TRADING_DEMO_BITGET_API_KEY',
  'TRADING_DEMO_BITGET_SECRET',
  'TRADING_DEMO_BITGET_PASSWORD',
  'TRADING_DEMO_OKX_API_KEY',
  'TRADING_DEMO_OKX_SECRET',
  'TRADING_DEMO_OKX_PASSWORD',
  'TRADING_BITGET_API_KEY',
  'TRADING_BITGET_SECRET',
  'TRADING_BITGET_PASSWORD',
  'TRADING_OKX_API_KEY',
  'TRADING_OKX_SECRET',
  'TRADING_OKX_PASSWORD',
  'TRADING_DINGTALK_ACCESS_TOKEN',
  'TRADING_DINGTALK_SECRET'
] as const;

export interface SafeError extends ErrorEvidence {}

export interface OperationalFields {
  readonly environment?: string;
  readonly accountAliases?: Readonly<Record<string, string>>;
  readonly phase?: string;
  readonly host?: string;
  readonly port?: number;
  readonly databasePath?: string;
  readonly exchangeIds?: readonly string[];
  readonly strategyId?: string;
  readonly strategyState?: string;
  readonly conclusion?: string;
  readonly failureCode?: string;
  readonly reason?: string;
  readonly role?: string;
  readonly exchangeId?: string;
  readonly strategyOrderId?: string;
  readonly clientOrderId?: string;
  readonly exchangeOrderId?: string;
  readonly check?: string;
  readonly evidence?: ErrorEvidence;
  readonly expected?: string;
  readonly actual?: string;
  readonly exposureKnown?: boolean;
  readonly marketSpot?: string;
  readonly marketContract?: string;
  readonly preGtcResidual?: string;
  readonly currentResidual?: string;
  readonly requestId?: string;
  readonly method?: string;
  readonly url?: string;
}

export interface OperationalLog {
  info(event: string, fields?: Readonly<OperationalFields>): void;
  warn(event: string, fields?: Readonly<OperationalFields>): void;
  error(
    event: string,
    error: unknown,
    fields?: Readonly<OperationalFields>
  ): void;
  fatal(
    event: string,
    error: unknown,
    fields?: Readonly<OperationalFields>
  ): void;
}

export function nonEmptySecrets(
  secrets: readonly string[]
): readonly string[] {
  return [...new Set(secrets.filter((secret) => secret.length !== 0))]
    .map((secret, index) => ({ secret, index }))
    .sort((left, right) => (
      Buffer.byteLength(right.secret, 'utf8')
      - Buffer.byteLength(left.secret, 'utf8')
      || left.index - right.index
    ))
    .map(({ secret }) => secret);
}

export function redactText(
  value: string,
  secrets: readonly string[]
): string {
  return redactEvidenceText(value, nonEmptySecrets(secrets));
}

export function utf8Prefix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maxBytes) return value;
  let end = Math.min(maxBytes, bytes.length);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

export function nonThrowingLogCall(call: () => unknown): void {
  try {
    const result = call();
    void Promise.resolve(result).catch(() => {});
  } catch {
    // Logging is never allowed to change service behavior.
  }
}

export function requestPathForLog(url: string): string {
  const queryStart = url.indexOf('?');
  return queryStart === -1 ? url : url.slice(0, queryStart);
}

function operationalFields(
  event: string,
  fields: Readonly<OperationalFields> | undefined,
  secrets: readonly string[]
): Record<string, unknown> {
  const output: Record<string, unknown> = {
    event: redactText(event, secrets)
  };
  if (fields?.environment !== undefined) output.environment = redactText(fields.environment, secrets);
  if (fields?.accountAliases !== undefined) output.accountAliases = Object.fromEntries(Object.entries(fields.accountAliases).map(([id, alias]) => [id, redactText(alias, secrets)]));
  if (fields?.phase !== undefined) {
    output.phase = redactText(fields.phase, secrets);
  }
  if (fields?.host !== undefined) {
    output.host = redactText(fields.host, secrets);
  }
  if (fields?.port !== undefined) output.port = fields.port;
  if (fields?.databasePath !== undefined) {
    output.databasePath = redactText(fields.databasePath, secrets);
  }
  if (fields?.exchangeIds !== undefined) {
    output.exchangeIds = fields.exchangeIds.map(
      (exchangeId) => redactText(exchangeId, secrets)
    );
  }
  if (fields?.strategyId !== undefined) {
    output.strategyId = redactText(fields.strategyId, secrets);
  }
  if (fields?.strategyState !== undefined) {
    output.strategyState = redactText(fields.strategyState, secrets);
  }
  if (fields?.conclusion !== undefined) {
    output.conclusion = redactText(fields.conclusion, secrets);
  }
  if (fields?.failureCode !== undefined) {
    output.failureCode = redactText(fields.failureCode, secrets);
  }
  if (fields?.reason !== undefined) {
    output.reason = redactText(fields.reason, secrets);
  }
  if (fields?.role !== undefined) {
    output.role = redactText(fields.role, secrets);
  }
  if (fields?.exchangeId !== undefined) {
    output.exchangeId = redactText(fields.exchangeId, secrets);
  }
  if (fields?.strategyOrderId !== undefined) {
    output.strategyOrderId = redactText(fields.strategyOrderId, secrets);
  }
  if (fields?.clientOrderId !== undefined) {
    output.clientOrderId = redactText(fields.clientOrderId, secrets);
  }
  if (fields?.exchangeOrderId !== undefined) {
    output.exchangeOrderId = redactText(fields.exchangeOrderId, secrets);
  }
  if (fields?.check !== undefined) output.check = redactText(fields.check, secrets);
  if (fields?.evidence !== undefined) output.evidence = projectErrorEvidence(fields.evidence, secrets);
  if (fields?.expected !== undefined) {
    output.expected = redactText(fields.expected, secrets);
  }
  if (fields?.actual !== undefined) {
    output.actual = redactText(fields.actual, secrets);
  }
  if (fields?.exposureKnown !== undefined) {
    output.exposureKnown = fields.exposureKnown;
  }
  if (fields?.marketSpot !== undefined) {
    output.marketSpot = redactText(fields.marketSpot, secrets);
  }
  if (fields?.marketContract !== undefined) {
    output.marketContract = redactText(fields.marketContract, secrets);
  }
  if (fields?.preGtcResidual !== undefined) {
    output.preGtcResidual = redactText(fields.preGtcResidual, secrets);
  }
  if (fields?.currentResidual !== undefined) {
    output.currentResidual = redactText(fields.currentResidual, secrets);
  }
  if (fields?.requestId !== undefined) {
    output.requestId = redactText(fields.requestId, secrets);
  }
  if (fields?.method !== undefined) {
    output.method = redactText(fields.method, secrets);
  }
  if (fields?.url !== undefined) {
    output.url = redactText(requestPathForLog(fields.url), secrets);
  }
  return output;
}

export function configuredSecretValues(env: NodeJS.ProcessEnv): string[] {
  return CREDENTIAL_KEYS.flatMap((key) => {
    const value = env[key];
    return value === undefined || value.length === 0 ? [] : [value];
  });
}

export function safeError(
  error: unknown,
  secrets: readonly string[] = []
): SafeError {
  return projectErrorEvidence(error, secrets, true);
}

function trustedErrorDetail(
  error: unknown,
  secrets: readonly string[]
): ErrorDetail | undefined {
  let detail: ErrorDetail;
  try {
    detail = projectTradeOpsError(error as TradeOpsError, secrets, true);
  } catch {
    return undefined;
  }
  return detail;
}

function operationalError(
  error: unknown,
  secrets: readonly string[]
): SafeError | ErrorDetail {
  return trustedErrorDetail(error, secrets) ?? safeError(error, secrets);
}

export function createAppLogger(destination?: DestinationStream): Logger {
  const options = {
    level: 'info',
    base: { service: 'trade-ops', version: '1.0.0' },
    redact: {
      paths: [...LOGGER_REDACT_PATHS],
      censor: '[Redacted]'
    }
  };
  return destination === undefined
    ? pino(options)
    : pino(options, destination);
}

export function createOperationalLog(
  logger: Logger,
  secretProvider: () => readonly string[]
): OperationalLog {
  return {
    info(event, fields): void {
      try {
        const secrets = secretProvider();
        const safeEvent = redactText(event, secrets);
        logger.info(operationalFields(event, fields, secrets), safeEvent);
      } catch {
        // Logging is never allowed to change service behavior.
      }
    },
    warn(event, fields): void {
      try {
        const secrets = secretProvider();
        const safeEvent = redactText(event, secrets);
        logger.warn(operationalFields(event, fields, secrets), safeEvent);
      } catch {
        // Logging is never allowed to change service behavior.
      }
    },
    error(event, error, fields): void {
      try {
        const secrets = secretProvider();
        const safeEvent = redactText(event, secrets);
        logger.error({
          ...operationalFields(event, fields, secrets),
          error: operationalError(error, secrets)
        }, safeEvent);
      } catch {
        // Logging is never allowed to change service behavior.
      }
    },
    fatal(event, error, fields): void {
      try {
        const secrets = secretProvider();
        const safeEvent = redactText(event, secrets);
        logger.fatal({
          ...operationalFields(event, fields, secrets),
          error: operationalError(error, secrets)
        }, safeEvent);
      } catch {
        // Logging is never allowed to change service behavior.
      }
    }
  };
}

export function nonThrowingOperationalLog(
  logger: OperationalLog | undefined
): OperationalLog | undefined {
  if (logger === undefined) {
    return undefined;
  }
  return {
    info(event, fields): void {
      try {
        const result: unknown = logger.info(event, fields);
        void Promise.resolve(result).catch(() => {});
      } catch {
        // Injected logging is never allowed to change service behavior.
      }
    },
    warn(event, fields): void {
      try {
        const result: unknown = logger.warn(event, fields);
        void Promise.resolve(result).catch(() => {});
      } catch {
        // Injected logging is never allowed to change service behavior.
      }
    },
    error(event, error, fields): void {
      try {
        const result: unknown = logger.error(event, error, fields);
        void Promise.resolve(result).catch(() => {});
      } catch {
        // Injected logging is never allowed to change service behavior.
      }
    },
    fatal(event, error, fields): void {
      try {
        const result: unknown = logger.fatal(event, error, fields);
        void Promise.resolve(result).catch(() => {});
      } catch {
        // Injected logging is never allowed to change service behavior.
      }
    }
  };
}

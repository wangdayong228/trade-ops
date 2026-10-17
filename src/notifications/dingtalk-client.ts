import { setTimeout, clearTimeout } from 'node:timers';
import type { DingtalkConfig } from '../config/dingtalk-config.js';
import type {
  DingtalkAttemptResult,
  FrozenNotificationPayload
} from '../monitoring/hedge-monitoring-types.js';
import { createHmac, createHash } from 'node:crypto';
import { redactEvidenceText } from '../errors/error-evidence.js';
import { projectErrorEvidence } from '../errors/trade-ops-error.js';
export interface DingtalkClientOptions {
  config: DingtalkConfig;
  fetch: typeof fetch;
  nowMs?: () => number;
  secretProvider?: () => readonly string[];
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}
export class DingtalkClient {
  constructor(readonly options: DingtalkClientOptions) {}
  configurationTag(): string | undefined {
    const config = this.options.config;
    return config.status === 'READY'
      ? createHash('sha256')
          .update(
            JSON.stringify([
              'dingtalk-protocol-1',
              config.accessToken,
              config.secret
            ])
          )
          .digest('hex')
      : undefined;
  }
  async send(
    payload: FrozenNotificationPayload
  ): Promise<DingtalkAttemptResult> {
    const { config } = this.options;
    if (config.status !== 'READY')
      return {
        kind: 'BLOCKED',
        scope: 'CHANNEL',
        evidence: {
          check: 'dingtalk.config',
          actual: config.status,
          reason: config.reason
        }
      };
    if (!payload.title || !payload.text || typeof payload.atAll !== 'boolean')
      return {
        kind: 'BLOCKED',
        scope: 'ITEM',
        evidence: {
          check: 'dingtalk.payload',
          expected: 'nonempty title/text and boolean atAll',
          actual: 'invalid payload'
        }
      };
    const now = this.options.nowMs?.() ?? Date.now();
    const timestamp = String(now);
    const sign = createHmac('sha256', config.secret)
      .update(`${timestamp}\n${config.secret}`, 'utf8')
      .digest('base64');
    const secrets = [
      config.accessToken,
      config.secret,
      sign,
      ...(this.options.secretProvider?.() ?? [])
    ];
    const url = new URL('https://oapi.dingtalk.com/robot/send');
    url.searchParams.set('access_token', config.accessToken);
    url.searchParams.set('timestamp', timestamp);
    url.searchParams.set('sign', sign);
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rateCooldown: number | undefined;
    let httpStatus: number | undefined;
    const deadline = new Promise<never>((_, reject) => {
      const expire = () => {
        abort.abort();
        reject(
          new Error(
            'DingTalk overall deadline exceeded: expected response and body within 10000ms'
          )
        );
      };
      timer = this.options.setTimer
        ? this.options.setTimer(expire, 10000)
        : setTimeout(expire, 10000);
    });
    try {
      const request = (async () => {
        const response = await this.options.fetch(url, {
          method: 'POST',
          redirect: 'manual',
          signal: abort.signal,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            msgtype: 'markdown',
            markdown: { title: payload.title, text: payload.text },
            at: { isAtAll: payload.atAll }
          })
        });
        httpStatus = response.status;
        const retryAfter = response.headers.get('retry-after');
        const retryMs =
          retryAfter === null
            ? 0
            : /^\d+$/.test(retryAfter)
              ? Number(retryAfter) * 1000
              : Math.max(0, Date.parse(retryAfter) - now);
        if (response.status === 429)
          rateCooldown = Math.max(
            600000,
            Number.isFinite(retryMs) ? retryMs : 0
          );
        if (response.status >= 300 && response.status < 400)
          return {
            kind: 'BLOCKED' as const,
            scope: 'CHANNEL' as const,
            evidence: {
              check: 'dingtalk.redirect',
              expected: 'no redirects',
              httpStatus: response.status,
              actual: 'redirect rejected without following'
            }
          };
        const body = await response.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          parsed = null;
        }
        const raw =
          parsed !== null &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>).errcode
            : undefined;
        const valid =
          typeof raw === 'number'
            ? Number.isSafeInteger(raw)
            : typeof raw === 'string' &&
              /^(?:0|-?[1-9]\d*)$/.test(raw) &&
              Number.isSafeInteger(Number(raw));
        const code = valid ? Number(raw) : null;
        const evidence = {
          check: 'dingtalk.response',
          httpStatus: response.status,
          errcode: valid ? raw : null,
          body: redactEvidenceText(body, secrets)
        };
        if (response.status === 429 && code === 0)
          return {
            kind: 'BLOCKED' as const,
            scope: 'CHANNEL' as const,
            evidence,
            cooldownMs: rateCooldown!
          };
        if (response.status === 429 || code === 410100)
          return {
            kind:
              code === 410100 ? ('REJECTED' as const) : ('UNKNOWN' as const),
            evidence,
            cooldownMs: Math.max(600000, Number.isFinite(retryMs) ? retryMs : 0)
          };
        if (response.status >= 500 || code === -1)
          return { kind: 'UNKNOWN' as const, evidence };
        if (code === 0 && response.ok)
          return { kind: 'ACCEPTED' as const, evidence };
        if (code === 0)
          return {
            kind: 'BLOCKED' as const,
            scope: 'CHANNEL' as const,
            evidence
          };
        if (code === null) return { kind: 'UNKNOWN' as const, evidence };
        // Official custom-robot table. 310000 groups keyword/time/signature/IP checks;
        // do not guess its subtype from errmsg. Unknown codes require protocol review.
        const channelCodes = new Set([400101, 400102, 400106, 400013, 310000]);
        const itemCodes = new Set([
          40035, 43004, 400105, 430101, 430102, 430103, 430104
        ]);
        return {
          kind: 'BLOCKED' as const,
          scope: itemCodes.has(code) ? ('ITEM' as const) : ('CHANNEL' as const),
          evidence,
          ...(channelCodes.has(code)
            ? { repairTag: this.configurationTag()! }
            : {})
        };
      })();
      return await Promise.race([request, deadline]);
    } catch (error) {
      return {
        kind: 'UNKNOWN',
        evidence: {
          httpStatus: httpStatus ?? null,
          error: projectErrorEvidence(error, secrets, false)
        },
        ...(rateCooldown === undefined ? {} : { cooldownMs: rateCooldown })
      };
    } finally {
      if (timer !== undefined) (this.options.clearTimer ?? clearTimeout)(timer);
    }
  }
}

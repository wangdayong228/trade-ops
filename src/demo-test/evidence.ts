import { openSync, writeSync, fsyncSync, closeSync, readFileSync } from 'node:fs';
import { check, object, positiveQuantity } from './config.js';

export type ExchangeId = 'bitget' | 'okx';
export interface SubmissionFact {
  utc: string; exchangeId: ExchangeId; method: 'POST'; path: string;
  clientOrderId: string; marketId: string; side: 'buy' | 'sell';
  quantity: string; type: string; price: string | null; positionSide: string | null;
}
export function readSubmissions(path: string): SubmissionFact[] {
  const text = readFileSync(path, 'utf8').trim();
  return text === '' ? [] : text.split('\n').map(line => JSON.parse(line) as SubmissionFact);
}
export function appendDurable(path: string, value: unknown): void {
  const fd = openSync(path, 'a', 0o600);
  try {
    const buffer = Buffer.from(`${JSON.stringify(value)}\n`);
    let offset = 0;
    while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
export function createSubmissionTransport(exchangeId: ExchangeId, evidencePath: string, transport: typeof fetch = fetch, submissionAllowed: () => boolean = () => true): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    if (method === 'POST') {
      check(submissionAllowed(), 'submission admission', 'live parent and active test process', 'stopping-or-disconnected');
      const path = new URL(request?.url ?? String(input)).pathname;
      const allowed = exchangeId === 'bitget' ? ['/api/v2/spot/trade/place-order', '/api/v2/mix/order/place-order'] : ['/api/v5/trade/order', '/api/v5/trade/batch-orders'];
      check(allowed.includes(path), 'submission path', 'registered create endpoint', path);
      const body = init?.body ?? (request ? await request.clone().text() : undefined);
      check(typeof body === 'string', 'submission body', 'JSON string', typeof body);
      const parsed: unknown = JSON.parse(body);
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      check(rows.length > 0, 'submission batch', 'nonempty', rows.length);
      const facts = rows.map(row => {
        const item = object(row, 'submission');
        const clientOrderId = item[exchangeId === 'bitget' ? 'clientOid' : 'clOrdId'];
        const marketId = item[exchangeId === 'bitget' ? 'symbol' : 'instId'];
        const side = item.side, type = item[exchangeId === 'bitget' ? 'orderType' : 'ordType'];
        check(typeof clientOrderId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(clientOrderId), 'submission client ID', 'nonempty safe client ID', 'missing-or-invalid');
        check(typeof marketId === 'string' && /^[A-Z0-9-]{1,64}$/.test(marketId), 'submission market', 'safe market ID', 'missing-or-invalid');
        check(side === 'buy' || side === 'sell', 'submission side', 'buy or sell', 'missing-or-invalid');
        check(typeof type === 'string' && ['market', 'limit'].includes(type), 'submission type', 'market or limit', 'missing-or-invalid');
        const quantity = positiveQuantity(item[exchangeId === 'bitget' ? 'size' : 'sz'], 'submission quantity');
        const priceValue = item[exchangeId === 'bitget' ? 'price' : 'px'];
        const price = priceValue === undefined ? null : positiveQuantity(priceValue, 'submission price');
        const positionSide = item[exchangeId === 'bitget' ? 'tradeSide' : 'posSide'];
        check(positionSide === undefined || ['open', 'short', 'net'].includes(String(positionSide)), 'submission position side', 'opening short or spot', 'invalid');
        return { utc: new Date().toISOString(), exchangeId, method: 'POST' as const, path, clientOrderId, marketId, side, quantity, type, price, positionSide: positionSide === undefined ? null : String(positionSide) };
      });
      // Every final transport attempt is recorded, including repeated SDK invocations.
      check(submissionAllowed(), 'submission admission', 'live parent at final send', 'stopping-or-disconnected');
      for (const fact of facts) appendDurable(evidencePath, fact);
    }
    return transport(input, init);
  };
}

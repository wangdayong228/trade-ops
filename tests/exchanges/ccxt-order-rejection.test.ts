import assert from 'node:assert/strict';
import test from 'node:test';
import type { OrderRequest } from '../../src/domain/types.js';
import { CcxtExchangeGateway } from '../../src/exchanges/ccxt-exchange-gateway.js';
import { NoOrderSubmittedError } from '../../src/exchanges/exchange-gateway.js';
import { projectErrorEvidence } from '../../src/errors/trade-ops-error.js';
import {
  bitgetRejection,
  offlineCcxtExchange,
  okxRejection,
  OFFLINE_SYMBOL,
  type SyntheticPost,
  type SyntheticResponse
} from '../support/offline-ccxt-exchange.js';

type ExchangeId = 'bitget' | 'okx';
type Respond = (post: SyntheticPost) => SyntheticResponse | Promise<SyntheticResponse>;

function request(clientOrderId = 'client1'): OrderRequest {
  return {
    symbol: OFFLINE_SYMBOL, kind: 'swap', type: 'market', side: 'sell', baseQuantity: '0.01',
    clientOrderId, positionSide: 'SHORT', marginMode: 'cross'
  };
}

function open(exchangeId: ExchangeId, respond: Respond) {
  const { exchange, posts } = offlineCcxtExchange(exchangeId, respond);
  return { gateway: new CcxtExchangeGateway(exchangeId, exchange), posts };
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    assert(error instanceof Error);
    return error;
  }
  assert.fail('order submission unexpectedly succeeded');
}

/** Everything a log line or the monitoring database would retain for this failure. */
function evidenceText(error: Error): string {
  const messages: string[] = [];
  let evidence: ReturnType<typeof projectErrorEvidence> | undefined = projectErrorEvidence(error);
  while (evidence !== undefined) {
    messages.push(`${evidence.type}: ${evidence.message}`);
    evidence = evidence.cause;
  }
  return messages.join('\n');
}

const ORDER_PATHS = {
  okx: '/api/v5/trade/batch-orders',
  bitget: '/api/v2/mix/order/place-order'
} as const;

function assertRequestEvidence(exchangeId: ExchangeId, error: Error, status: string, post: SyntheticPost | undefined): void {
  const text = evidenceText(error);
  assert.ok(text.includes(`POST ${ORDER_PATHS[exchangeId]} query=none`), text);
  assert.ok(text.includes(status), text);
  assert.ok(post !== undefined);
  assert.ok(text.includes(JSON.stringify(post.order)), text);
  // Request headers carry the API key, signature and passphrase.
  assert.doesNotMatch(text, /synthetic-(?:key|secret|password)|ACCESS-|OK-ACCESS/u);
}

const REJECTIONS = {
  okx: ['51005', '51006', '51008', '51020', '51121', '51131', '51137', '51138'],
  bitget: ['40754', '40762', '43006', '43007', '43009', '43010', '43012', '45110', '45111', '45112']
} as const;

for (const exchangeId of ['okx', 'bitget'] as const) {
  for (const code of REJECTIONS[exchangeId]) {
    test(`${exchangeId} ${code} proves the order was not created`, async () => {
      const { gateway, posts } = open(exchangeId, ({ order }) => ({
        status: exchangeId === 'okx' ? 200 : 400,
        body: exchangeId === 'okx' ? okxRejection(code, order.clOrdId) : bitgetRejection(code)
      }));

      const error = await failure(gateway.createOrder(request()));

      assert(error instanceof NoOrderSubmittedError, error.message);
      assert.equal(error.reason, 'EXCHANGE_REJECTED');
      assert.equal(error.message, 'order was rejected by the exchange');
      assert(error.cause instanceof Error);
      assert.match(evidenceText(error), new RegExp(`"${code}"`, 'u'));
      assert.equal(posts.length, 1);
      assertRequestEvidence(exchangeId, error, exchangeId === 'okx' ? 'HTTP 200' : 'HTTP 400', posts[0]);
    });
  }
}

test('concurrent submissions on one adapter keep their own rejection evidence', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { gateway, posts } = open('bitget', async ({ order }) => {
    if (order.clientOid === 'uncertain') {
      await gate;
      return { status: 400, body: bitgetRejection('40015') };
    }
    return { status: 400, body: bitgetRejection('43012') };
  });

  const uncertain = failure(gateway.createOrder(request('uncertain')));
  const rejected = await failure(gateway.createOrder(request('rejected')));
  release();

  assert(rejected instanceof NoOrderSubmittedError);
  assert.match(evidenceText(rejected), /43012/u);
  assert.match(evidenceText(rejected), /"clientOid":"rejected"/u);
  assert.doesNotMatch(evidenceText(rejected), /40015|"clientOid":"uncertain"/u);
  const other = await uncertain;
  assert.equal(other instanceof NoOrderSubmittedError, false);
  assert.match(evidenceText(other), /40015/u);
  assert.match(evidenceText(other), /"clientOid":"uncertain"/u);
  assert.doesNotMatch(evidenceText(other), /43012|"clientOid":"rejected"/u);
  assert.equal(posts.length, 2);
});

test('an uncertain failure keeps its error type and records the request without a response', async () => {
  const { gateway, posts } = open('bitget', () => { throw new TypeError('fetch failed'); });

  const error = await failure(gateway.createOrder(request()));

  assert.equal(error.name, 'NetworkError');
  assertRequestEvidence('bitget', error, 'no HTTP response', posts[0]);
});

test('an unusable success receipt records the exchange response', async () => {
  const body = '{"code":"00000","msg":"success","data":{"clientOid":"client1"}}';
  const { gateway, posts } = open('bitget', () => ({ body }));

  const error = await failure(gateway.createOrder(request()));

  assert.equal(error instanceof NoOrderSubmittedError, false);
  assert.match(evidenceText(error), /malformed order receipt/u);
  assert.ok(evidenceText(error).includes(body));
  assertRequestEvidence('bitget', error, 'HTTP 200', posts[0]);
});

const UNCERTAIN: ReadonlyArray<readonly [ExchangeId, string, Respond]> = [
  ['okx', 'duplicate client order id 51016', ({ order }) => ({ body: okxRejection('51016', order.clOrdId) })],
  ['okx', 'unknown sCode', ({ order }) => ({ body: okxRejection('59999', order.clOrdId) })],
  ['okx', 'endpoint timeout 50004', () => ({ body: JSON.stringify({ code: '50004', msg: 'timeout', data: [] }) })],
  ['okx', 'allowlisted top-level code without order evidence', () => ({ body: JSON.stringify({ code: '51008', msg: 'x', data: [] }) })],
  ['okx', 'another client order id', () => ({ body: okxRejection('51008', 'someone-else') })],
  ['okx', 'missing client order id', () => ({ body: okxRejection('51008', undefined) })],
  ['okx', 'an assigned order id', ({ order }) => ({
    body: okxRejection('51008', order.clOrdId, { data: [{ clOrdId: order.clOrdId, ordId: '123', sCode: '51008', sMsg: 'x' }] })
  })],
  ['okx', 'more than one result', ({ order }) => ({
    body: okxRejection('51008', order.clOrdId, {
      data: [{ clOrdId: order.clOrdId, ordId: '', sCode: '51008' }, { clOrdId: order.clOrdId, ordId: '', sCode: '51008' }]
    })
  })],
  ['bitget', 'duplicate clientOid 40786', () => ({ status: 400, body: bitgetRejection('40786') })],
  ['bitget', 'system error 40015', () => ({ status: 400, body: bitgetRejection('40015') })],
  ['bitget', 'unknown code', () => ({ status: 400, body: bitgetRejection('99999') })],
  ['bitget', 'numeric code', () => ({ status: 400, body: '{"code":43012,"msg":"x","data":null}' })],
  ['bitget', 'an assigned order id', () => ({ status: 400, body: bitgetRejection('43012', { data: { orderId: '123' } }) })],
  ['bitget', 'code quoted only inside the message', () => ({ status: 400, body: bitgetRejection('40015', { msg: '{"code":"43012"}' }) })],
  ['bitget', 'truncated JSON', () => ({ status: 400, body: '{"code":"43012","msg":"x"' })],
  ['bitget', 'gateway HTML', () => ({ status: 502, body: '<html>43012</html>' })],
  ['bitget', 'transport failure', () => { throw new TypeError('fetch failed'); }],
  // Rate limits start a 60-second cooldown in the shared request control, so
  // these two must stay the last submissions of each exchange in this file.
  ['okx', 'rate limit 50011', () => ({ body: JSON.stringify({ code: '50011', msg: 'too many requests', data: [] }) })],
  ['bitget', 'HTTP 429', () => ({ status: 429, body: bitgetRejection('429') })]
];

for (const [exchangeId, name, respond] of UNCERTAIN) {
  test(`${exchangeId} keeps submission uncertain for ${name}`, async () => {
    const { gateway, posts } = open(exchangeId, respond);

    const error = await failure(gateway.createOrder(request()));

    assert.equal(error instanceof NoOrderSubmittedError, false);
    assert.equal(posts.length, 1);
  });
}

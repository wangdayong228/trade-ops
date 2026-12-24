import assert from 'node:assert/strict';
import test from 'node:test';
import { Decimal } from 'decimal.js';
import type { ExecutionMode } from '../../src/domain/types.js';
import { TradeOpsError, type ErrorCode } from '../../src/errors/trade-ops-error.js';
import { ExchangeRegistry } from '../../src/exchanges/exchange-registry.js';
import { PreflightService } from '../../src/strategy/preflight-service.js';
import { FakeExchangeGateway } from '../support/fake-exchange-gateway.js';

const SYMBOL = 'BTC/USDT';
const MODES: readonly ExecutionMode[] = ['CONCURRENT', 'SPOT_FIRST', 'CONTRACT_FIRST'];

function fixture(exchangeId = 'okx', options: {
  spotBalance?: string; swapBalance?: string; spotPrice?: string; swapPrice?: string;
  leverage?: string; marginMode?: 'isolated' | 'cross';
} = {}) {
  const gateway = new FakeExchangeGateway(exchangeId);
  for (const kind of ['spot', 'swap'] as const) {
    gateway.markets.set(`${kind}:${SYMBOL}`, {
      exchangeId, symbol: SYMBOL, marketId: `BTC-USDT-${kind}`, kind,
      base: 'BTC', quote: 'USDT', active: true, amountStep: kind === 'spot' ? '0.001' : '1',
      contractSize: kind === 'spot' ? '1' : '0.001', minBaseAmount: '0.001', priceStep: '0.1'
    });
    gateway.lastPrices.set(`${kind}:${SYMBOL}`, kind === 'spot' ? options.spotPrice ?? '100' : options.swapPrice ?? '120');
  }
  gateway.accountSettings = { marginMode: options.marginMode ?? 'isolated', positionMode: 'hedged', leverage: options.leverage ?? '2' };
  gateway.fetchFreeBalance = async (asset, kind) => {
    gateway.balanceRequests.push({ asset, kind });
    return kind === 'spot' ? options.spotBalance ?? '160' : options.swapBalance ?? '160';
  };
  const service = new PreflightService(new ExchangeRegistry(new Map([[exchangeId, gateway]])));
  const input = { spotExchangeId: exchangeId, contractExchangeId: exchangeId, symbol: SYMBOL,
    requestedBaseQuantity: '1', mode: 'CONCURRENT' as ExecutionMode };
  return { gateway, service, input, run: (mode = input.mode) => service.run({ ...input, mode }) };
}

function failure(code: ErrorCode, field: string): (error: unknown) => boolean {
  return error => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.detail.code, code);
    assert.equal(error.detail.subject.type, 'account');
    assert.equal('field' in error.detail.subject && error.detail.subject.field, field);
    return true;
  };
}

for (const exchangeId of ['bitget', 'okx']) {
  for (const mode of MODES) test(`${exchangeId} same-exchange ${mode} keeps distinct market legs`, async () => {
    const f = fixture(exchangeId);
    const result = await f.run(mode);
    assert.equal(result.spotExchangeId, exchangeId);
    assert.equal(result.contractExchangeId, exchangeId);
    assert.equal(result.spotMarket.kind, 'spot');
    assert.equal(result.contractMarket.kind, 'swap');
    assert.notEqual(result.spotMarket.marketId, result.contractMarket.marketId);
    assert.equal(result.contractMarket.contractSize, '0.001');
    assert.equal(result.effectiveBaseQuantity, '1');
    assert.deepEqual(f.gateway.balanceRequests, [{ asset: 'USDT', kind: 'spot' }, { asset: 'USDT', kind: 'swap' }]);
    assert.equal(f.gateway.createdRequests.length, 0);
  });
}

for (const marginMode of ['isolated', 'cross'] as const) {
  for (const [balance, accepted] of [
    ['159.999999999999999999', false], ['160', true], ['160.000000000000000001', true]
  ] as const) test(`OKX same-exchange ${marginMode} requires combined funds at ${balance}`, async () => {
    const f = fixture('okx', { spotBalance: balance, swapBalance: balance, marginMode });
    if (accepted) await f.run();
    else await assert.rejects(f.run(), failure('BALANCE_INSUFFICIENT', 'sharedBalance'));
    assert.equal(f.gateway.createdRequests.length, 0);
  });
}

test('OKX same-exchange refuses counting the same 100 USDT twice and reports the actual arithmetic', async () => {
  const f = fixture('okx', { spotBalance: '100', swapBalance: '100' });
  await assert.rejects(f.run(), error => {
    failure('BALANCE_INSUFFICIENT', 'sharedBalance')(error);
    const detail = (error as TradeOpsError).detail;
    assert.match(String(detail.expected), /320/);
    for (const evidence of ['spotFreeUsdt=100', 'contractFreeUsdt=100', 'sharedFreeUsdt=100',
      'spotQuoteNotional=100', 'contractQuoteNotional=120', 'leverage=2', 'sharedCapacity=200', 'requiredCapacity=320']) {
      assert.ok(String(detail.actual).includes(evidence), `missing ${evidence}: ${String(detail.actual)}`);
    }
    return true;
  });
});

for (const [spotBalance, swapBalance] of [['159.9', '200'], ['200', '159.9']] as const) {
  test(`OKX same-exchange uses the smaller observed balance: ${spotBalance}/${swapBalance}`, async () => {
    await assert.rejects(fixture('okx', { spotBalance, swapBalance }).run(), failure('BALANCE_INSUFFICIENT', 'sharedBalance'));
  });
}

test('OKX same-exchange does not round a nonterminating margin division into sufficient funds', async () => {
  await assert.rejects(fixture('okx', { spotPrice: '100', swapPrice: '1', leverage: '3',
    spotBalance: '100.3333333333333333333333333333333333333333',
    swapBalance: '100.3333333333333333333333333333333333333333' }).run(), failure('BALANCE_INSUFFICIENT', 'sharedBalance'));
  await fixture('okx', { spotPrice: '100', swapPrice: '1', leverage: '3',
    spotBalance: '100.3333333333333333333333333333333333333334',
    swapBalance: '100.3333333333333333333333333333333333333334' }).run();
});

test('OKX same-exchange combined arithmetic preserves more than 40 significant digits and the global Decimal context', async () => {
  const precision = Decimal.precision;
  const spotPrice = '1' + '0'.repeat(50);
  const balance = '1' + '0'.repeat(49) + '1.5';
  await fixture('okx', { spotPrice, swapPrice: '3', spotBalance: balance, swapBalance: balance }).run();
  const below = '1' + '0'.repeat(49) + '1.499999999999999999';
  await assert.rejects(fixture('okx', { spotPrice, swapPrice: '3', spotBalance: below, swapBalance: below }).run(),
    failure('BALANCE_INSUFFICIENT', 'sharedBalance'));
  assert.equal(Decimal.precision, precision);
});

test('OKX same-exchange fails closed with the required precision when the sum exceeds its resource budget', async () => {
  const f = fixture('okx', { swapPrice: '1e-1000001', spotBalance: '1000', swapBalance: '1000' });
  await assert.rejects(f.run(), error => {
    failure('BALANCE_UNAVAILABLE', 'sharedBalance')(error);
    const detail = (error as TradeOpsError).detail;
    assert.match(String(detail.expected), /1000000/);
    assert.match(String(detail.actual), /1000005/);
    return true;
  });
  assert.equal(f.gateway.createdRequests.length, 0);
});

test('Bitget same-exchange funds remain in separate spot and contract pools', async () => {
  const result = await fixture('bitget', { spotBalance: '100.5', swapBalance: '60' }).run();
  assert.equal(result.spotFreeUsdt, '100.5');
  assert.equal(result.contractFreeUsdt, '60');
  for (const options of [{ spotBalance: '100.49', swapBalance: '200' }, { spotBalance: '200', swapBalance: '59.99' }]) {
    await assert.rejects(fixture('bitget', options).run(), failure('BALANCE_INSUFFICIENT', 'balance'));
  }
});

for (const exchangeId of ['bitget', 'okx']) {
  for (const kind of ['spot', 'swap'] as const) {
    for (const value of ['NaN', '-1', 'Infinity']) test(`${exchangeId} same-exchange blocks invalid ${kind} balance ${value}`, async () => {
      const f = fixture(exchangeId, kind === 'spot' ? { spotBalance: value } : { swapBalance: value });
      await assert.rejects(f.run(), failure('BALANCE_UNAVAILABLE', 'balance'));
      assert.equal(f.gateway.createdRequests.length, 0);
    });
    test(`${exchangeId} same-exchange blocks unavailable ${kind} balance`, async () => {
      const f = fixture(exchangeId);
      const read = f.gateway.fetchFreeBalance.bind(f.gateway);
      f.gateway.fetchFreeBalance = async (asset, requestedKind) => {
        if (requestedKind === kind) throw new Error(`synthetic ${kind} balance unavailable`);
        return read(asset, requestedKind);
      };
      await assert.rejects(f.run(), failure('BALANCE_UNAVAILABLE', 'balance'));
      assert.equal(f.gateway.createdRequests.length, 0);
    });
  }
  test(`${exchangeId} same-exchange preserves market kind identity checks`, async () => {
    const f = fixture(exchangeId);
    f.gateway.markets.get(`swap:${SYMBOL}`)!.kind = 'spot';
    await assert.rejects(f.run(), (error: unknown) => {
      assert.ok(error instanceof TradeOpsError);
      assert.equal(error.detail.code, 'MARKET_IDENTITY_MISMATCH');
      return true;
    });
    assert.deepEqual(f.gateway.balanceRequests, []);
  });
  test(`${exchangeId} same-exchange refuses one-way accounts before reading funds`, async () => {
    const f = fixture(exchangeId);
    f.gateway.accountSettings.positionMode = 'one-way';
    await assert.rejects(f.run(), failure('ACCOUNT_POSITION_MODE_MISMATCH', 'positionMode'));
    assert.deepEqual(f.gateway.balanceRequests, []);
  });
}

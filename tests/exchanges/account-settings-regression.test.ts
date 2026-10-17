import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bitget as BitgetCcxtAdapter,
  okx as OkxCcxtAdapter
} from 'ccxt';
import type { CcxtExchangeLike } from '../../src/exchanges/ccxt-exchange-gateway.js';
import { BitgetProfile } from '../../src/exchanges/profiles/bitget-profile.js';
import { OkxProfile } from '../../src/exchanges/profiles/okx-profile.js';
import { TradeOpsError } from '../../src/errors/trade-ops-error.js';

const symbol = 'BTC/USDT:USDT';
const marketId = 'BTC-USDT-SWAP';

function exchangeDouble(overrides: Partial<CcxtExchangeLike>): CcxtExchangeLike {
  return {
    id: 'test',
    precisionMode: 0,
    has: {},
    loadMarkets: async () => ({}),
    amountToPrecision: (_symbol, amount) => String(amount),
    priceToPrecision: (_symbol, price) => String(price),
    fetchBalance: async () => ({}),
    fetchTicker: async () => ({}),
    createOrder: async () => {
      throw new Error('not used by account settings tests');
    },
    fetchOrder: async () => {
      throw new Error('not used by account settings tests');
    },
    fetchOpenOrders: async () => [],
    fetchClosedOrders: async () => [],
    fetchPositions: async () => [],
    fetchLeverage: async () => ({}),
    fetchPositionMode: async () => ({}),
    ...overrides
  };
}

test('Bitget rejects an unknown raw margin mode that pinned CCXT normalizes to isolated', async () => {
  const parsed = new BitgetCcxtAdapter().parseLeverage({
    posMode: 'hedge_mode',
    marginMode: 'portfolio',
    isolatedShortLever: '3'
  });
  assert.equal(parsed.marginMode, 'isolated');

  const settings = await new BitgetProfile().fetchAccountSettings(
    exchangeDouble({
      fetchLeverage: async () => parsed as unknown as Record<string, unknown>
    }),
    symbol
  );

  assert.deepEqual({
    marginMode: settings.marginMode,
    positionMode: settings.positionMode,
    leverage: settings.leverage
  }, {
    marginMode: 'unknown',
    positionMode: 'hedged',
    leverage: null
  });
  assert.match(settings.evidence?.message ?? '', /portfolio/);
});

test('Bitget binds raw cross leverage to the matching unified short leverage', async () => {
  const parsed = new BitgetCcxtAdapter().parseLeverage({
    posMode: 'hedge_mode',
    marginMode: 'crossed',
    crossedMarginLeverage: '5'
  });
  parsed.shortLeverage = 3;

  const settings = await new BitgetProfile().fetchAccountSettings(
    exchangeDouble({
      fetchLeverage: async () => parsed as unknown as Record<string, unknown>
    }),
    symbol
  );

  assert.equal(settings.marginMode, 'cross');
  assert.equal(settings.leverage, null);
  assert.match(settings.evidence?.message ?? '', /crossedMarginLeverage/);
});

test('Bitget accepts raw isolated mode only when raw and unified short leverage agree', async () => {
  const parsed = new BitgetCcxtAdapter().parseLeverage({
    posMode: 'hedge_mode',
    marginMode: 'isolated',
    isolatedShortLever: '3.0',
    isolatedLongLever: '99'
  });
  assert.equal(parsed.marginMode, 'isolated');
  assert.equal(parsed.shortLeverage, 3);

  const settings = await new BitgetProfile().fetchAccountSettings(
    exchangeDouble({
      fetchLeverage: async () => parsed as unknown as Record<string, unknown>
    }),
    symbol
  );

  assert.deepEqual(settings, {
    marginMode: 'isolated', positionMode: 'hedged', leverage: '3'
  });
});

test('Bitget rejects a missing raw mode even when unified mode is cross', async () => {
  const settings = await new BitgetProfile().fetchAccountSettings(
    exchangeDouble({
      fetchLeverage: async () => ({
        info: { posMode: 'hedge_mode', crossedMarginLeverage: '3' },
        marginMode: 'cross', shortLeverage: 3
      })
    }),
    symbol
  );

  assert.equal(settings.marginMode, 'unknown');
  assert.equal(settings.leverage, null);
});

test('OKX rejects mixed raw modes even when pinned CCXT reports cross from the final row', async () => {
  const parsed = new OkxCcxtAdapter().parseLeverage([
    { instId: marketId, mgnMode: 'isolated', posSide: 'short', lever: '5' },
    { instId: marketId, mgnMode: 'cross', posSide: 'long', lever: '5' }
  ]);
  parsed.symbol = symbol;
  assert.equal(parsed.marginMode, 'cross');
  assert.equal(parsed.shortLeverage, 5);

  await assert.rejects(
    new OkxProfile().fetchAccountSettings(
      exchangeDouble({
        fetchPositionMode: async () => ({ hedged: true }),
        fetchPositions: async () => [],
        fetchLeverage: async () => parsed as unknown as Record<string, unknown>
      }),
      symbol,
      marketId
    ),
    (error: unknown) => {
      if (!(error instanceof TradeOpsError)) return false;
      assert.equal(error.detail.code, 'ACCOUNT_MARGIN_MODE_MISMATCH');
      assert.match(error.detail.message, /isolated/);
      return true;
    }
  );
});

test('OKX binds short candidates to their raw leverage instead of accepting a long row', async () => {
  const parsed = new OkxCcxtAdapter().parseLeverage([
    { instId: marketId, mgnMode: 'cross', posSide: 'short', lever: '5' },
    { instId: marketId, mgnMode: 'cross', posSide: 'long', lever: '7' }
  ]);
  parsed.symbol = symbol;
  assert.equal(parsed.shortLeverage, 5);
  parsed.shortLeverage = 7;

  await assert.rejects(
    new OkxProfile().fetchAccountSettings(
      exchangeDouble({
        fetchPositionMode: async () => ({ hedged: true }),
        fetchPositions: async () => [],
        fetchLeverage: async () => parsed as unknown as Record<string, unknown>
      }),
      symbol,
      marketId
    ),
    (error: unknown) => {
      if (!(error instanceof TradeOpsError)) return false;
      assert.equal(error.detail.code, 'ACCOUNT_LEVERAGE_MISMATCH');
      return true;
    }
  );
});

for (const positionSide of ['short', 'net', ''] as const) {
  test(`OKX accepts a raw ${positionSide === '' ? 'empty' : positionSide} short candidate and ignores long leverage`, async () => {
    const parsed = new OkxCcxtAdapter().parseLeverage([
      { instId: marketId, mgnMode: 'cross', posSide: positionSide, lever: '5' },
      { instId: marketId, mgnMode: 'cross', posSide: 'long', lever: '99' }
    ]);
    parsed.symbol = symbol;

    const settings = await new OkxProfile().fetchAccountSettings(
      exchangeDouble({
        fetchPositionMode: async () => ({ hedged: true }),
        fetchPositions: async () => [],
        fetchLeverage: async () => parsed as unknown as Record<string, unknown>
      }),
      symbol,
      marketId
    );

    assert.deepEqual(settings, {
      marginMode: 'cross', positionMode: 'hedged', leverage: '5'
    });
  });
}

test('OKX rejects missing short candidates and conflicting raw short leverage', async () => {
  const noCandidate = new OkxCcxtAdapter().parseLeverage([
    { instId: marketId, mgnMode: 'cross', posSide: 'long', lever: '5' }
  ]);
  noCandidate.symbol = symbol;
  const conflict = new OkxCcxtAdapter().parseLeverage([
    { instId: marketId, mgnMode: 'cross', posSide: 'short', lever: '5' },
    { instId: marketId, mgnMode: 'cross', posSide: 'net', lever: '7' }
  ]);
  conflict.symbol = symbol;

  for (const parsed of [noCandidate, conflict]) {
    await assert.rejects(
      new OkxProfile().fetchAccountSettings(
        exchangeDouble({
          fetchPositionMode: async () => ({ hedged: true }),
          fetchPositions: async () => [],
          fetchLeverage: async () => parsed as unknown as Record<string, unknown>
        }),
        symbol,
        marketId
      ),
      (error: unknown) => error instanceof TradeOpsError
    );
  }
});

test('account profile checks do not execute a later own accessor after a margin failure', async () => {
  let leverageReads = 0;
  const raw = {
    posMode: 'hedge_mode',
    marginMode: 'portfolio',
    get isolatedShortLever() {
      leverageReads += 1;
      throw new Error('must not read leverage');
    }
  };
  const response = {
    info: raw,
    marginMode: 'isolated',
    get shortLeverage() {
      leverageReads += 1;
      throw new Error('must not read unified leverage');
    }
  };

  const settings = await new BitgetProfile().fetchAccountSettings(
    exchangeDouble({ fetchLeverage: async () => response }),
    symbol
  );
  assert.equal(settings.marginMode, 'unknown');
  assert.equal(leverageReads, 0);
});

for (const [name, response] of [
  ['a later raw isolated mode', {
    info: [
      {
        instId: marketId, mgnMode: 'cross', posSide: 'short', lever: '5'
      },
      { instId: marketId, mgnMode: 'isolated', posSide: 'short', lever: '5' }
    ],
    symbol, marginMode: 'cross', shortLeverage: 5
  }],
  ['a unified isolated mode', {
    info: [{
      instId: marketId, mgnMode: 'cross', posSide: 'short', lever: '5'
    }],
    symbol, marginMode: 'isolated', shortLeverage: 5
  }]
] as const) {
  test(`OKX reports ${name} before reading raw leverage`, async () => {
    let reads = 0;
    const guarded = structuredClone(response) as Record<string, unknown>;
    const rows = guarded.info as Array<Record<string, unknown>>;
    Object.defineProperty(rows[0]!, 'lever', {
      get() { reads += 1; throw new Error('leverage must remain unread'); }
    });

    await assert.rejects(
      new OkxProfile().fetchAccountSettings(
        exchangeDouble({
          fetchPositionMode: async () => ({ hedged: true }),
          fetchPositions: async () => [],
          fetchLeverage: async () => guarded
        }),
        symbol,
        marketId
      ),
      (error: unknown) => (
        error instanceof TradeOpsError
        && error.detail.code === 'ACCOUNT_MARGIN_MODE_MISMATCH'
      )
    );
    assert.equal(reads, 0);
  });
}

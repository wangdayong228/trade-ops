import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const modulePath = '../../src/demo-test/evidence.js';
test('signed create attempts are durable before send, retries counted and secrets excluded', async () => {
  const { createSubmissionTransport } = await import(modulePath);
  const dir = mkdtempSync(join(tmpdir(), 'demo-facts-')), path = join(dir, 'facts.jsonl');
  try {
    let sends = 0;
    const transport = createSubmissionTransport('okx', path, async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        sends++;
        assert.equal(readFileSync(path, 'utf8').trim().split('\n').length, sends);
      }
      return new Response('{}');
    });
    const request = { method: 'POST', headers: { 'OK-ACCESS-SIGN': 'synthetic-secret' }, body: JSON.stringify([{ instId: 'ETH-USDT-SWAP', clOrdId: 'cid1', side: 'sell', sz: '600', ordType: 'market', posSide: 'short', tdMode: 'cross', secret: 'synthetic-secret' }]) };
    await transport('https://invalid.example/api/v5/trade/batch-orders', request);
    await transport('https://invalid.example/api/v5/trade/batch-orders', request);
    const facts = readFileSync(path, 'utf8');
    assert.equal(facts.includes('synthetic-secret'), false);
    assert.equal(JSON.parse(facts.split('\n')[0]!).quantity, '600');
    assert.equal(sends, 2);
    await transport('https://invalid.example/api/v5/trade/order', { method: 'GET' });
    assert.equal(readFileSync(path, 'utf8').trim().split('\n').length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('missing identity, invalid create and evidence write failure block all sends', async () => {
  const { createSubmissionTransport } = await import(modulePath);
  let sends = 0;
  const transport = createSubmissionTransport('bitget', '/missing-demo-evidence-dir/facts.jsonl', async () => { sends++; return new Response('{}'); });
  await assert.rejects(transport('https://invalid.example/api/v2/spot/trade/place-order', { method: 'POST', body: JSON.stringify({ symbol: 'ETHUSDT', clientOid: 'cid1', side: 'buy', size: '2', orderType: 'market' }) }), /ENOENT/);
  await assert.rejects(transport('https://invalid.example/api/v2/spot/trade/place-order', { method: 'POST', body: JSON.stringify({ symbol: 'ETHUSDT', side: 'buy', size: '2', orderType: 'market' }) }), /client/);
  assert.equal(sends, 0);
});

test('submission admission is rechecked at the final transport boundary after parent loss', async () => {
  const { createSubmissionTransport } = await import(modulePath);
  const dir = mkdtempSync(join(tmpdir(), 'demo-stop-facts-'));
  let allowed = false, sends = 0;
  const path = join(dir, 'facts.jsonl');
  try {
    const transport = createSubmissionTransport('bitget', path, async () => { sends++; return new Response('{}'); }, () => allowed);
    const input = { method: 'POST', body: JSON.stringify({ symbol: 'ETHUSDT', clientOid: 'cid1', side: 'buy', size: '2', orderType: 'market' }) };
    await assert.rejects(transport('https://invalid.example/api/v2/spot/trade/place-order', input), /admission/);
    assert.equal(sends, 0);
    allowed = true;
    await transport('https://invalid.example/api/v2/spot/trade/place-order', input);
    assert.equal(sends, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

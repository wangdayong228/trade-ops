import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import { monitoringFixture } from '../support/hedge-monitoring-fixture.js';

type Event = { preventDefault(): void };
class Element {
  value = ''; checked = false; disabled = false; hidden = false; required = false;
  className = ''; href = ''; dataset: Record<string, string> = {};
  attributes: Record<string, string> = {}; children: Element[] = [];
  focusCount = 0; scrollCount = 0;
  listeners = new Map<string, Array<(event: Event) => unknown>>();
  private text = '';
  constructor(readonly tagName = 'div') {}
  set textContent(value: string) { this.text = String(value); this.children = []; }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(' '); }
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.text = ''; this.children = children; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  reportValidity() { return true; }
  focus() { this.focusCount++; } scrollIntoView() { this.scrollCount++; }
  addEventListener(name: string, fn: (event: Event) => unknown) {
    this.listeners.set(name, [...this.listeners.get(name) ?? [], fn]);
  }
  async emit(name: string) { for (const fn of this.listeners.get(name) ?? []) await fn({ preventDefault() {} }); }
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
async function workbench(f: ReturnType<typeof monitoringFixture>) {
  const html = await readFile('public/index.html', 'utf8');
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map(match => match[1]!);
  assert.equal(new Set(ids).size, ids.length, 'each control and output has a unique ID');
  const elements = new Map(ids.map(id => [id, new Element()]));
  for (const match of html.matchAll(/<\w+\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
    if (/\bhidden\b/.test(match[0])) elements.get(match[1]!)!.hidden = true;
  }
  const element = (id: string) => { assert.ok(elements.has(id), `missing #${id}`); return elements.get(id)!; };
  const calls: Array<{ url: string; init?: Record<string, any> }> = [];
  const timers = new Map<number, { fn: () => unknown; ms: number }>();
  const events = new Map<string, Array<() => unknown>>(); let timer = 0;
  let lostConfirmation = false, offline = false;
  const listen = (name: string, fn: () => unknown) => events.set(name, [...events.get(name) ?? [], fn]);
  const browserWindow: Record<string, any> = {
    location: { search: '', pathname: '/' }, history: { replaceState(_s: unknown, _t: string, url: string) { browserWindow.lastUrl = url; } },
    addEventListener: listen
  };
  const context = createContext({
    document: { hidden: false, querySelector: (selector: string) => element(selector.slice(1)), getElementById: element,
      createElement: (tag: string) => new Element(tag), createDocumentFragment: () => new Element(), addEventListener: listen },
    window: browserWindow, URLSearchParams, AbortController, Date, TextEncoder, crypto: webcrypto,
    setTimeout: (fn: () => unknown, ms: number) => { timers.set(++timer, { fn, ms }); return timer; },
    clearTimeout: (id: number) => timers.delete(id),
    fetch: async (url: string, init?: Record<string, any>) => {
      calls.push({ url, ...(init ? { init } : {}) });
      const u = new URL(url, 'http://localhost'); const q = Object.fromEntries(u.searchParams);
      let data: unknown; let status = 200;
      if (url === '/api/exchanges') data = { exchanges: ['okx', 'bitget'] };
      else if (url === '/api/hedges/preflight') {
        const strategy = f.repository.getStrategy(f.strategyId);
        data = { id: strategy.id, state: strategy.state, preflight: strategy.preflight }; status = 201;
      } else if (url.endsWith('/confirm')) {
        assert.equal(url, `/api/hedges/${f.strategyId}/confirm`);
        if (lostConfirmation) throw new Error('synthetic confirmation response lost');
        data = { accepted: true }; status = 202;
      } else {
        if (offline) throw new Error('synthetic monitor offline');
        if (u.pathname === '/api/hedges/monitoring') data = f.monitoring.list(q);
        else if (u.pathname === '/api/hedges/alerts') data = f.monitoring.alerts(q);
        else if (u.pathname.endsWith('/events')) data = f.monitoring.events(u.pathname.split('/')[3]!, q);
        else if (u.pathname.endsWith('/monitoring')) data = f.monitoring.detail(u.pathname.split('/')[3]!);
        else throw new Error(`unexpected fixture URL ${url}`);
      }
      return { ok: status < 400, status, json: async () => data };
    }
  });
  for (const match of html.matchAll(/<script src="\/([^"?]+)" defer><\/script>/g)) {
    runInContext(await readFile(`public/${match[1]}`, 'utf8'), context, { filename: match[1]! });
  }
  await settle();
  for (const [id, value] of Object.entries({ 'spot-exchange': 'okx', 'contract-exchange': 'bitget', symbol: 'BTC/USDT', 'base-quantity': '1', mode: 'CONCURRENT' })) element(id).value = value;
  return { element, elements, calls, timers, events, window: browserWindow, text: (id: string) => element(id).textContent,
    lost: () => { lostConfirmation = true; }, offline: () => { offline = true; },
    preflight: async () => { await element('preflight-form').emit('submit'); assert.equal(element('confirm-button').disabled, true); } };
}

test('one page runs the actual opening and monitoring scripts together; composer preserves its draft', async t => {
  const f = monitoringFixture(); t.after(f.close); const page = await workbench(f);
  assert.equal(page.element('composer').hidden, true);
  assert.match(page.text('hedge-task-meta'), new RegExp(f.strategyId));
  await page.element('new-hedge').emit('click'); assert.equal(page.element('composer').hidden, false);
  page.element('symbol').value = 'ETH/USDT';
  await page.element('close-composer').emit('click');
  await page.element('new-hedge').emit('click');
  assert.equal(page.element('symbol').value, 'ETH/USDT');
  assert.equal(page.calls.filter(call => call.init?.method === 'POST').length, 0);
  assert.equal([...page.timers.values()].filter(item => item.ms === 5000).length, 1);
});

test('monitor selection and failed refresh cannot change the prepared target, draft or risk acknowledgement', async t => {
  const f = monitoringFixture(); t.after(f.close); const page = await workbench(f); await page.preflight();
  page.element('risk-ack').checked = true; await page.element('risk-ack').emit('change');
  const second = f.repository.createPending(f.repository.getStrategy(f.strategyId).preflight).id;
  await page.window.tradeOpsMonitoring.select(second); await settle();
  assert.equal(page.text('strategy-id'), f.strategyId); assert.equal(page.element('risk-ack').checked, true);
  assert.equal(page.element('confirm-button').disabled, false); assert.equal(page.element('base-quantity').value, '1');
  assert.match(page.text('hedge-task-meta'), new RegExp(second));
  page.offline(); await page.element('hedge-refresh').emit('click');
  assert.equal(page.element('hedge-content').dataset.stale, 'true');
  assert.equal(page.text('strategy-id'), f.strategyId); assert.equal(page.element('risk-ack').checked, true);
  assert.equal(page.calls.filter(call => call.init?.method === 'POST').length, 1);
});

for (const lost of [false, true]) test(`confirmation ${lost ? 'response lost' : 'accepted'} selects only the original task for read-only monitoring`, async t => {
  const f = monitoringFixture(); t.after(f.close); const page = await workbench(f); await page.preflight();
  if (lost) page.lost();
  page.element('risk-ack').checked = true; await page.element('risk-ack').emit('change');
  await page.element('confirm-button').emit('click'); await settle(); await page.element('confirm-button').emit('click');
  assert.equal(page.window.lastUrl, `/?id=${f.strategyId}#task-detail`);
  assert.ok(page.calls.some(call => call.url === `/api/hedges/${f.strategyId}/monitoring`));
  assert.equal(page.calls.filter(call => call.url.endsWith('/confirm')).length, 1);
  assert.equal(page.element('risk-ack').checked, false);
  assert.match(page.text('operator-message'), lost ? /response lost/ : /受理/);
  assert.equal(f.spot.createdRequests.length + f.contract.createdRequests.length, 0);
});

test('compatibility entry only redirects the task ID to the same workbench without network access', async () => {
  const html = await readFile('public/hedges.html', 'utf8');
  assert.match(html, /hedges-redirect.js/); let target = '', requests = 0;
  for (const match of html.matchAll(/<script src="\/([^"?]+)" defer><\/script>/g)) {
    runInNewContext(await readFile(`public/${match[1]}`, 'utf8'), {
      URLSearchParams, AbortController, setTimeout, clearTimeout,
      document: { getElementById: () => ({ textContent: '', dataset: {} }) },
      fetch: async () => { requests++; throw new Error('compatibility entry must not request data'); },
      window: { location: { search: '?id=task%2Fexample&unexpected=discard', replace: (url: string) => { target = url; } } }
    });
  }
  await settle();
  assert.equal(target, '/?id=task%2Fexample#task-detail');
  assert.equal(requests, 0);
});


test('a same-page confirmation evidence link preserves a new draft after another monitor selection', async t => {
 const f=monitoringFixture();t.after(f.close);const page=await workbench(f);await page.preflight();
 page.lost();page.element('risk-ack').checked=true;await page.element('risk-ack').emit('change');
 await page.element('confirm-button').emit('click');await settle();
 const link=page.element('operator-message').children.at(-1)!;
 assert.ok(link.listeners.has('click'),'read-only evidence link must select in place');
 const other=f.repository.createPending(f.repository.getStrategy(f.strategyId).preflight).id;
 await page.window.tradeOpsMonitoring.select(other);
 page.element('symbol').value='ETH/USDT';await page.element('symbol').emit('input');
 await link.emit('click');await settle();
 assert.match(page.text('hedge-task-meta'),new RegExp(f.strategyId));
 assert.equal(page.element('symbol').value,'ETH/USDT');
 assert.equal(page.calls.filter(c=>c.url.endsWith('/confirm')).length,1);
});

test('returning from page lifecycle resumes exactly one monitor poll without resetting a draft', async t => {
 const f=monitoringFixture();t.after(f.close);const page=await workbench(f);
 page.element('symbol').value='ETH/USDT';
 for(const fn of page.events.get('pagehide')??[])await fn();
 assert.equal(page.timers.size,0);
 for(const fn of page.events.get('pageshow')??[])await fn();await settle();
 assert.equal([...page.timers.values()].filter(timer=>timer.ms===5000).length,1);
 assert.equal(page.element('symbol').value,'ETH/USDT');
 assert.equal(page.calls.filter(c=>c.init?.method==='POST').length,0);
});

test('preflight shows an empty invitation until validated, then invalidates both preview and authorization with the draft', async t => {
  const f = monitoringFixture(); t.after(f.close); const page = await workbench(f);
  assert.equal(page.element('preview-empty').hidden, false);
  assert.equal(page.element('preview-data').hidden, true);
  await page.preflight();
  assert.equal(page.element('preview-empty').hidden, true);
  assert.equal(page.element('preview-data').hidden, false);
  assert.match(page.text('preview-spot'), /现货.*OKX/i);
  assert.match(page.text('preview-contract'), /合约.*Bitget/i);
  page.element('risk-ack').checked = true; await page.element('risk-ack').emit('change');
  page.element('symbol').value = 'ETH/USDT'; await page.element('symbol').emit('input');
  assert.equal(page.element('preview-empty').hidden, false);
  assert.equal(page.element('preview-data').hidden, true);
  assert.equal(page.element('risk-ack').checked, false);
  assert.equal(page.element('confirm-button').disabled, true);
  await page.window.tradeOpsMonitoring.select(f.strategyId); await settle();
  assert.equal(page.element('preview-data').hidden, true);
  assert.equal(page.calls.filter(c => c.init?.method === 'POST').length, 1);
});

test('opening the composer and selecting a task reveal their destinations to keyboard users', async t => {
  const f = monitoringFixture(); t.after(f.close); const page = await workbench(f);
  await page.element('new-hedge').emit('click');
  assert.equal(page.element('task-type').focusCount, 1);
  assert.equal(page.element('composer').scrollCount, 1);
  await page.window.tradeOpsMonitoring.select(f.strategyId); await settle();
  assert.equal(page.element('task-detail').focusCount, 1);
  assert.equal(page.element('task-detail').scrollCount, 1);
  assert.equal(page.calls.filter(c => c.init?.method === 'POST').length, 0);
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { monitoringFixture } from '../support/hedge-monitoring-fixture.js';
class Element {
  children: Element[] = [];
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  listeners = new Map<string, (e?: unknown) => unknown>();
  value = '';
  disabled = false;
  hidden = false;
  open = false;
  className = '';
  href = '';
  private text = '';
  constructor(readonly tagName = 'div') {}
  set textContent(v: string) {
    this.text = v;
    this.children = [];
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join(' ');
  }
  append(...v: Element[]) {
    this.children.push(...v);
  }
  replaceChildren(...v: Element[]) {
    this.text = '';
    this.children = v;
  }
  setAttribute(k: string, v: string) {
    this.attributes[k] = v;
  }
  addEventListener(k: string, fn: (e?: unknown) => unknown) {
    this.listeners.set(k, fn);
  }
  focus() {}
  scrollIntoView() {}
}
async function monitoringPage(
  f: ReturnType<typeof monitoringFixture>,
  transform: (url: string, data: unknown) => unknown = (_url, data) => data
) {
  const html = await readFile('public/index.html', 'utf8');
  const elements = new Map(
    [...html.matchAll(/id="([^"]+)"/g)].map((m) => [m[1]!, new Element()])
  );
  const events = new Map<string, () => unknown>(),
    timers = new Map<number, { fn: () => void; ms: number }>();
  let timerId = 0,
    fail = false;
  const doc = {
    hidden: false,
    getElementById: (id: string) => {
      assert.ok(elements.has(id), id);
      return elements.get(id)!;
    },
    createElement: (tag: string) => new Element(tag),
    createDocumentFragment: () => new Element(),
    addEventListener: (name: string, fn: () => unknown) => events.set(name, fn)
  };
  const calls: string[] = [];
  runInNewContext(await readFile('public/hedges.js', 'utf8'), {
    document: doc,
    window: {
      location: { search: `?id=${f.strategyId}` },
      history: { replaceState() {} },
      addEventListener() {}
    },
    URLSearchParams,
    AbortController,
    Date,
    console,
    fetch: async (url: string) => {
      calls.push(url);
      if (fail) throw new Error('synthetic disconnected');
      const u = new URL(url, 'http://localhost');
      const query = Object.fromEntries(u.searchParams);
      const data =
        u.pathname === '/api/hedges/monitoring'
          ? f.monitoring.list(query)
          : u.pathname === '/api/hedges/alerts'
            ? f.monitoring.alerts(query)
            : u.pathname.endsWith('/events')
              ? f.monitoring.events(u.pathname.split('/')[3]!, query)
              : f.monitoring.detail(u.pathname.split('/')[3]!);
      return { ok: true, status: 200, json: async () => transform(url, data) };
    },
    setTimeout: (fn: () => void, ms: number) => {
      const id = ++timerId;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => timers.delete(id)
  });
  const settle = () => new Promise<void>((r) => setImmediate(r));
  await settle();
  return {
    elements,
    events,
    timers,
    doc,
    calls,
    text: (id: string) => elements.get(id)!.textContent,
    fail: () => {
      fail = true;
    },
    settle,
    refresh: async () => {
      await elements.get('hedge-refresh')!.listeners.get('click')?.();
      await settle();
    }
  };
}
test('ongoing execution stays visible even with no alerts; rows and evidence use text nodes', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  const gate = f.pauseSubmission('SPOT_MARKET'),
    run = f.coordinator.confirmAndExecute(f.strategyId);
  await gate.entered;
  try {
    const page = await monitoringPage(f);
    assert.match(page.text('hedge-state'), /对冲中/);
    assert.match(page.text('hedge-actions'), /提交中/);
    assert.match(page.text('hedge-legs'), /现货|合约/);
  } finally {
    gate.release();
    await run;
  }
  assert.doesNotMatch(await readFile('public/hedges.js', 'utf8'), /innerHTML/);
});
test('failed refresh preserves the last state and marks it stale; hidden pauses and visible resumes', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.coordinator.confirmAndExecute(f.strategyId);
  const page = await monitoringPage(f);
  assert.match(page.text('hedge-state'), /完整性已验证/);
  assert.ok([...page.timers.values()].some((t) => t.ms === 5000));
  page.fail();
  await page.refresh();
  assert.match(page.text('hedge-age'), /过期/);
  assert.equal(page.elements.get('hedge-content')!.dataset.stale, 'true');
  assert.match(page.text('hedge-state'), /已对冲/);
  page.doc.hidden = true;
  page.events.get('visibilitychange')?.();
  assert.equal(page.timers.size, 0);
  page.doc.hidden = false;
  page.events.get('visibilitychange')?.();
  await page.settle();
  assert.ok(page.calls.length > 4);
});
test('waiting GTC displays the exact 1 / (0.6 + 0.1) progress without a completion claim', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.executeToWaitingGtc();
  const page = await monitoringPage(f);
  assert.match(page.text('hedge-state'), /对冲中.*GTC/);
  assert.match(page.text('hedge-residual-value'), /0\.3/);
  assert.match(page.text('hedge-matching'), /70\.00%/);
  assert.doesNotMatch(page.text('hedge-state'), /完整性已验证/);
  assert.match(page.text('hedge-legs'), /0\.1/);
  assert.match(page.text('hedge-stages'), /GTC 对冲.*等待/);
  assert.match(page.text('hedge-residual-value'), /BTC/);
});

test('task scanning separates the symbol, full identity and exchanges while keeping exact order evidence available', async t => {
  const f = monitoringFixture(); t.after(f.close); await f.executeToWaitingGtc();
  const page = await monitoringPage(f);
  assert.equal(page.text('hedge-task'), 'BTC/USDT');
  assert.match(page.text('hedge-task-meta'), new RegExp(f.strategyId));
  const row = page.elements.get('hedge-rows')!.children[0]!;
  assert.equal(row.children.length, 5);
  assert.match(row.children[1]!.textContent, /现货.*OKX/i);
  assert.match(row.children[1]!.textContent, /合约.*Bitget/i);
  assert.match(page.text('hedge-residual-value'), /0\.3 BTC/);
  assert.doesNotMatch(page.text('hedge-integrity'), /完整性已验证/);
  assert.match(page.text('hedge-legs'), /0\.7 BTC/);
  assert.match(page.text('hedge-legs'), /GTC 限价 60000 USDT/u);
  assert.match(page.text('hedge-legs'), /client ID/);
  assert.match(page.text('hedge-legs'), /exchange ID/);
  assert.ok(page.elements.get('hedge-legs')!.children.every(leg => leg.children.some(child => child.tagName === 'details')));
});

test('read-only polling keeps the selected task order evidence expanded', async t => {
  const f = monitoringFixture(); t.after(f.close); await f.executeToWaitingGtc();
  const page = await monitoringPage(f);
  const leg = page.elements.get('hedge-legs')!.children[0]!;
  leg.children.find(child => child.tagName === 'details')!.open = true;
  await page.refresh();
  assert.equal(page.elements.get('hedge-legs')!.children[0]!.children.find(child => child.tagName === 'details')!.open, true);
  assert.match(page.text('hedge-legs'), /client ID/);
});

test('notification delivery details remain readable across automatic refreshes', async t => {
  const f = monitoringFixture(); t.after(f.close);
  const page = await monitoringPage(f);
  page.elements.get('notification-health')!.children[1]!.open = true;
  await page.refresh();
  assert.equal(page.elements.get('notification-health')!.children[1]!.open, true);
  assert.match(page.text('notification-health'), /未知重试.*历史未知/s);
});
test('malformed money units and healthy claims fail closed without replacing the last trustworthy snapshot', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.coordinator.confirmAndExecute(f.strategyId);
  let corrupt = false;
  const page = await monitoringPage(f, (url, data) =>
    corrupt && url.includes('/monitoring?')
      ? { ...(data as object), health: { status: 'invented-status' } }
      : data
  );
  corrupt = true;
  await page.refresh();
  assert.equal(page.elements.get('hedge-content')!.dataset.stale, 'true');
  assert.match(page.text('hedge-message'), /health/);
  assert.match(page.text('hedge-state'), /已对冲/);
});

test('the overall timeout includes a hung JSON body, keeps requests serial, and ignores its late result', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.coordinator.confirmAndExecute(f.strategyId);
  let holdBody = false;
  let release!: () => void;
  const page = await monitoringPage(f, async (_url, data) => {
    if (holdBody) {
      holdBody = false;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return data;
  });
  const initialCalls = page.calls.length;
  holdBody = true;
  const pending = page.refresh();
  await page.settle();
  assert.equal(page.calls.length, initialCalls + 1);
  assert.ok(![...page.timers.values()].some((timer) => timer.ms === 5000));
  const timeout = [...page.timers.values()].find(
    (timer) => timer.ms === 10000
  )!;
  assert.ok(timeout);
  timeout.fn();
  await pending;
  assert.match(page.text('hedge-message'), /10 秒.*响应读取/);
  assert.equal(page.elements.get('hedge-content')!.dataset.stale, 'true');
  await page.refresh();
  assert.equal(page.elements.get('hedge-content')!.dataset.stale, 'false');
  release();
  await page.settle();
  assert.equal(page.elements.get('hedge-content')!.dataset.stale, 'false');
  assert.equal(page.text('hedge-message'), '');
  assert.equal(
    page.calls.length,
    initialCalls + 5,
    'late body cannot start the remaining old requests'
  );
});

test('switching tasks while an old body is pending immediately marks stale and cannot show the old task as current', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.coordinator.confirmAndExecute(f.strategyId);
  const otherId = f.repository.createPending(
    f.repository.getStrategy(f.strategyId).preflight
  ).id;
  let holdBody = false;
  let release!: () => void;
  const page = await monitoringPage(f, async (_url, data) => {
    if (holdBody) {
      holdBody = false;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return data;
  });
  holdBody = true;
  const pending = page.refresh();
  await page.settle();
  await page.refresh();
  const row = page.elements
    .get('hedge-rows')!
    .children.find((el) => el.textContent.includes(otherId))!;
  assert.ok(row);
  await row.children[0]!.children[0]!.listeners.get('click')!();
  assert.match(page.text('hedge-message'), new RegExp(otherId));
  assert.equal(page.elements.get('hedge-content')!.dataset.stale, 'true');
  release();
  await pending;
  await page.settle();
  assert.match(page.text('hedge-task-meta'), new RegExp(otherId));
  assert.match(page.text('hedge-state'), /待确认/);
  assert.doesNotMatch(page.text('hedge-state'), /完整性已验证/);
  assert.equal(page.elements.get('hedge-content')!.dataset.stale, 'false');
});

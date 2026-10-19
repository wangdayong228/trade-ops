# 同交易所对冲实施计划

> **执行方式：** 使用 `executing-plans` 在当前会话逐项实施，步骤以复选框跟踪；收尾按 `requesting-code-review` 和 `affected-path-review` 审查实际行为路径。

**目标：** 单次和循环任务支持 Bitget/Bitget、OKX/OKX，并保留完整资金校验和订单隔离。

**架构：** 复用现有预检、gateway、repository、循环服务和界面。增加 OKX 共享资金精确比较及 Bitget 经典余额来源检查，删除四层异所限制，不改变公共接口或状态模型。

**技术栈：** 沿用 Node.js >=20、严格 TypeScript、固定 CCXT 4.5.68、Decimal.js、better-sqlite3、Fastify、原生浏览器脚本与 node:test；不新增依赖。

## 全局约束

- 实施依据：[已批准设计](../specs/2026-10-18-same-exchange-hedging-design.md)；遵循 `docs/standards/code-rules.md`。
- 仅使用 fake gateway、合成 CCXT 响应、临时环境值和临时或 in-memory SQLite。
- 不读取真实 credentials 或真实 `.env`，不调用任何真实 exchange API，不打开业务数据库。
- 不运行实际服务、`test:demo` 或 `test:integration`；普通 `npm test` 是离线验证入口。
- 维持现有配置、schema、确认、完全对账、实际成交口径、报价币预算和恢复合同。
- 金额运算不得经过 JS Number；精确运算超过 1,000,000 位资源预算时阻断。
- 本机检查使用 `PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH`，匹配现有 SQLite ABI 和 CCXT ESM 支持。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| `src/strategy/preflight-service.ts` | 请求放开同所、OKX 合计资金比较与具体失败证据 |
| `src/exchanges/ccxt-exchange-gateway.ts` | Bitget swap 余额的经典账户来源验证；配置 CCXT 数字字符串模式以保留精度 |
| `src/domain/hedge-loop.ts` | 循环参数允许同所 |
| `src/storage/sqlite-strategy-repository.ts` | 保存、加载同所预检快照 |
| `public/app.js` | 加载同所任务，保留市场与订单身份验证 |
| `tests/strategy/same-exchange-preflight.test.ts` | 同所组合、资金临界值、读取失败与精度测试 |
| `tests/acceptance/same-exchange-hedging.test.ts` | 单次/循环、完整对账、GTC、持久化恢复和 HTTP 失败安全 |
| 现有 gateway / domain / frontend 测试 | 合成余额结构、循环输入及浏览器同所恢复回归 |
| README、操作指南、原设计及计划 | 当前操作合同与历史适用关系 |

### Task 1：同所预检和资金正确性

**接口：** 继续使用 `PreflightService.run(input, phase?)` 和 `ExchangeGateway.fetchFreeBalance('USDT', kind)`，不修改签名。

- [x] 写失败测试 `tests/strategy/same-exchange-preflight.test.ts`，为同一 fake gateway 配置 spot 和 swap 市场，分别记录按 kind 的读取。覆盖两家交易所 × 三种模式。

```typescript
for (const exchangeId of ['bitget', 'okx']) {
  for (const mode of ['CONCURRENT', 'SPOT_FIRST', 'CONTRACT_FIRST'] as const) {
    test(`${exchangeId} same-exchange ${mode} keeps distinct market legs`, async () => {
      const gateway = new FakeExchangeGateway(exchangeId);
      for (const kind of ['spot', 'swap'] as const) {
        gateway.markets.set(`${kind}:BTC/USDT`, {
          exchangeId, symbol: 'BTC/USDT', marketId: `BTCUSDT-${kind}`, kind,
          base: 'BTC', quote: 'USDT', active: true, amountStep: '0.001',
          contractSize: '1', minBaseAmount: '0.001', priceStep: '0.1'
        });
        gateway.lastPrices.set(`${kind}:BTC/USDT`, kind === 'spot' ? '100' : '120');
      }
      const service = new PreflightService(new ExchangeRegistry(new Map([[exchangeId, gateway]])));
      const result = await service.run({ spotExchangeId: exchangeId, contractExchangeId: exchangeId,
        symbol: 'BTC/USDT', requestedBaseQuantity: '1', mode });
      assert.equal(result.spotMarket.kind, 'spot');
      assert.equal(result.contractMarket.kind, 'swap');
      assert.deepEqual(gateway.balanceRequests, [{ asset: 'USDT', kind: 'spot' }, { asset: 'USDT', kind: 'swap' }]);
      assert.equal(gateway.createdRequests.length, 0);
    });
  }
}
```

资金矩阵固定为：OKX S=100、C=120、L=2、F=160 临界值上下各 0.000000000000000001；F=100 的重复计数陷阱；两次余额分别高低时均取小；isolated/cross；L=3 不整除保证金；大于 40 位有效数字；巨大指数差超出资源预算；无效余额、读取失败、市场身份冲突和单向持仓。Bitget 使用不同两侧余额验证独立性及各侧不足。

- [x] 在 `tests/exchanges/ccxt-gateway.test.ts` 增加经典余额通过、UTA/缺失/错误币种/重复币种来源拒绝测试，并检查具体 `BALANCE_UNAVAILABLE` 证据；合成 `info` 结构使用锁定 CCXT 的真实 parseBalance/parseUtaBalance 语义。
- [x] 执行红灯：`npm run build && node --test dist/tests/strategy/same-exchange-preflight.test.js dist/tests/exchanges/ccxt-gateway.test.js`。同所正常用例应因旧异所校验失败；UTA 拒绝用例应因缺失异常失败，不能因 TS 错误判红灯。
- [x] 实现最小改动：删除 `validateRequest` 的相同交易所分支；预检两次余额有效后，OKX 同所执行 `min(Fspot,Fswap) × L >= S × L + C` 精确比较。使用现有 `exactProduct` 与局部精确加法，预算超限时给出实际精度，余额不足时列出两次余额、S/C/L 及比较两侧。保留原有分腿检查顺序。
- [x] Bitget swap 余额在现有数值验证后，要求原始 `info` 为数组且唯一 USDT 经典合约行以 `marginCoin: USDT` 标识，拒绝 UTA 资产行及来源不完整响应；错误只报告诊断字段，不输出完整账户对象。
- [x] 更新旧预检拒绝测试，只保留“不支持的交易所”断言；更新成功 gateway 测试的合成经典余额来源。
- [x] 执行绿灯：`npm run build && node --test dist/tests/strategy/preflight-service.test.js dist/tests/strategy/same-exchange-preflight.test.js dist/tests/exchanges/ccxt-gateway.test.js`。

### Task 2：输入、存储和前端贯通

**接口：** `validateHedgeLoopInput`、repository 及 HTTP/browser 字段保持现有签名和格式。

- [x] 在现有 domain 测试增加两家同所合法输入；在浏览器单次和循环测试增加完整、内部一致的同所预检及加载响应，检查风险确认仍未自动授权，spot/swap 身份错配仍拒绝。

```typescript
for (const exchangeId of ['bitget', 'okx']) {
  test(`loop input allows ${exchangeId} for both legs`, async () => {
    const { validateHedgeLoopInput } = await domain();
    const input = { ...INPUT, spotExchangeId: exchangeId, contractExchangeId: exchangeId };
    assert.deepEqual(validateHedgeLoopInput(input), input);
  });
}
```

- [x] 执行红灯：`npm run build && node --test --test-name-pattern='same-exchange|both legs' dist/tests/domain/hedge-loop.test.js dist/tests/http/server.test.js dist/tests/http/hedge-loop-ui.test.js`。观察旧 guard 明确拒绝合法同所数据。
- [x] 删除 `validateHedgeLoopInput`、`publicPreflightSnapshot` 与 `validatedLoadedInput` 的交易所相同分支；保留其余逐字段验证。
- [x] 将原“相同交易所非法”测试换为真实市场身份冲突测试，删除 domain 非法矩阵中相同交易所项。
- [x] 执行绿灯：`npm run build && node --test dist/tests/domain/hedge-loop.test.js dist/tests/storage/sqlite-repository.test.js dist/tests/http/server.test.js dist/tests/http/hedge-loop-ui.test.js dist/tests/http/frontend-workbench-ui.test.js`。

### Task 3：完整交易路径和文档

**接口：** 测试通过既有 `composeService`、HTTP inject、confirmation、coordinator、monitor、loop service；无生产接口或状态变更。

- [x] 建立 `tests/acceptance/same-exchange-hedging.test.ts`：每个交易所由唯一 fake gateway 同时服务两市场，独立订单 ledger 按稳定 clientOrderId 和 kind 查回；临时 SQLite 支持关闭重开。复用已有 `installLoopOrderLedger` 的报价币预算语义，不把 Bitget 市价买入伪造为基础币订单。
- [x] 两家同所 × 三种模式分别验证单次和两轮循环的完整确认、成交及完全对账；同时验证 GTC 只补正确腿、相同 exchangeOrderId 在不同市场仍正确查回、未知提交恢复不重复创建、临时 SQLite 重开可加载。
- [x] 对 OKX 合计余额不足与无效账户设置，HTTP 预检返回失败且 strategies/loops/orders 均为空；循环后续轮资金不足停止新轮次，当前未完成时不创建下一轮。
- [x] 执行：`npm run build && node --test dist/tests/acceptance/same-exchange-hedging.test.js dist/tests/acceptance/hedge-opening.test.js dist/tests/acceptance/hedge-loop.test.js dist/tests/acceptance/quote-budget.test.js`。
- [x] README 开头与操作指南说明同所和跨所可选、OKX 合计资金、Bitget 经典账户来源要求；原开仓和循环的 spec/plan 顶部增加本设计替代关系。
- [x] 运行普通 `npm test`、`git diff --check`，记录命令、退出状态与关键输出；完成影响路径审查，修复有证据的问题后仅重跑相关检查。
- [x] 进行 `verification-before-completion`、`consistency-check`、`post-verification-check`，逐项勾选完成项，记录工作区与剩余限制。

### Task 4：修复 CCXT 余额归一化造成的精度丢失

用户于 2026-10-19 在审查后要求修复。此前 Task 1–3 的通过记录只覆盖当时用例，不能证明真实 parser 的高精度余额边界；本任务补齐该缺口，不改写此前验证发生过的事实。

**文件：** `src/exchanges/ccxt-exchange-gateway.ts` 的客户端构造选项；`tests/exchanges/ccxt-gateway.test.ts` 的真实配置工厂/parser/预检回归。接口继续为 `fetchFreeBalance('USDT', kind): Promise<string>`，沿用现有 `Numeric` 类型。

- [x] 使用显式 fake environment 与拒绝网络的 transport 创建真实交易客户端；对 OKX `parseTradingBalance` 和 Bitget `parseBalance` 的原始高精度余额断言 gateway 返回完整字符串。覆盖两市场、余额临界值下方/恰好/上方，保留经典来源检查。测试全部使用合成数据。
- [x] 用同一真实 gateway 服务 OKX 两腿，配置真实工厂的 parser 与 fake CCXT 调用，验证共享资金门槛 160 USDT 的上下边界；补充三模式下低于门槛的拒绝与无订单提交。先运行 build 和相关测试，确认红灯来自 `160` 与原文不符或缺少 `BALANCE_INSUFFICIENT`。
- [x] 在 `createConfiguredCcxtExchange` 的构造选项设置 `number: String`，沿用 CCXT 的余额/价格/订单字段语义与现有 gateway 验证。不得修改依赖、全局 Decimal、公共接口、账户模式或资金公式。
- [x] 运行相关测试及普通 `npm test`、`git diff --check`；记录红绿灯、命令、退出状态和关键输出，复核客户端 → parser → gateway → 同所预检及确认/循环调用路径。
- [x] 完成补充审查、一致性及计划核销，保留当前分支和 worktree。

## 计划自检

覆盖设计第 1/4 节的同所输入与身份、第 5 节的共享/独立资金、第 6 节的测试矩阵和历史文档适用关系。不存在新依赖、schema、状态、自动订单重试或账户修改；未要求真实服务验证。用户已授权实施，计划完成后在本会话继续执行，不再次索取实施授权。

## Task 1–3 执行证据（2026-10-19）

- 基线：固定上述 Node 后 `npm test` 退出 0，2569/2569 通过。初次环境排查发现 PATH 下 Node 26 与 SQLite ABI 不匹配、Node 20.11 的 CJS/ESM 支持不满足已有测试，未修改依赖。
- Task 1 红灯：新增入口/来源测试退出 1；移除入口 guard 后独立运行资金矩阵仍有 8 项 `Missing expected rejection`，证明缺失合计检查。
- Task 1 绿灯：build 和 preflight / same-exchange-preflight / ccxt-gateway 三组测试退出 0，436/436 通过。
- Task 2 红灯：domain/browser 六项因旧异所 guard 拒绝；storage 两项保存重开因 `must differ` 拒绝，命令均退出 1。
- Task 2 绿灯：build 和 domain / sqlite-repository / server / hedge-loop-ui / frontend-workbench-ui 五组测试退出 0，631/631 通过。
- Task 3：新增同所验收 33 项；build 和 same-exchange-hedging / hedge-opening / hedge-loop / quote-budget 四组 acceptance 退出 0，130/130 通过。重复远端 ID 用例先保存 open 订单，再重开 SQLite 按 kind 查回终态；未知提交用例验证隐藏期间只查询、不重发。
- Task 1–3 收尾全量：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test` 退出 0，包含 `tsc -p tsconfig.json`；关键输出为 `tests 2658`、`pass 2658`、`fail 0`、`skipped 0`。日志：`/tmp/trade-ops-same-exchange-final-full.log`。
- `git diff --check` 退出 0，无输出。README/操作指南及四份历史文件的新增适用性链接均已核对。
- 独立审查：同模型 `gpt-6.1-sol` / `xhigh` 会话核验通过；逐项检查输入、账户/余额、角色→kind/side/clientOrderId、持久化、CCXT 市场解析、查询、完全对账、GTC 及 monitor/loop 恢复。Task 1/2、Task 3 与完整行为路径均未发现有具体证据的 Critical、Important 或 Minor 问题；审查代理另运行八份已编译相关离线测试，退出 0。
- 一致性检查：会话决策、当前 spec/plan 内部表述、实现/调用方、配置及文档五个维度均通过；公共接口、依赖和配置无新增项。历史文档只通过顶部说明限定替代范围，未改写既有执行、对账或恢复合同。
- 计划核销：共 19 项，核销前 18 项已勾选，本次新增勾选收尾项 1 项，剩余 0 项。
- 交付位置：分支 `feat/same-exchange-hedging`，worktree `/Users/dayong/myspace/myproject/trade-ops/.worktrees/same-exchange-hedging`；保留未提交修改，未合并或发布。Bitget UTA 不在支持范围；启动仍须配置两家；资金校验是快照估算；未运行真实交易所或模拟盘联网验收。

## Task 4 精度修复证据（2026-10-19）

- 审查发现并离线复现：固定 CCXT 默认 `Number` 将原始余额 `159.999999999999999999` 归一化为 `160`，gateway 再转 Decimal 时已无法恢复。此前独立审查及 2658 项绿色测试未覆盖真实配置工厂的此边界，其无发现结论由本节补充。
- 红灯：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm run build` 退出 0；随后同 Node 的 `node --test --test-name-pattern='configured parser' dist/tests/exchanges/ccxt-gateway.test.js` 退出 1，`pass 11`、`fail 21`、`skipped 305`。失败包括 10 项余额舍入、3 项共享资金缺少拒绝、4 项价格舍入、4 项成交量舍入。日志：`/tmp/trade-ops-same-exchange-precision-red.log`。
- 最小修复：`createConfiguredCcxtExchange` 以 `number: String` 创建两家 trading client。回归继续使用生产配置工厂、锁定 CCXT 的真实 parser、显式 fake credentials 和拒绝网络的 transport；gateway 的外部 I/O 由已有 `CcxtDouble` 提供合成数据。
- 绿灯：同上 build 和指定测试命令均退出 0，`pass 32`、`fail 0`、`skipped 305`。覆盖两家 × 两市场 × 三余额边界、OKX `availEq` 优先及 `availBal` 回退、Bitget `maxTransferOut` 优先与 UTA 拒绝、OKX 三模式共享资金边界、两家两市场的价格与成交量精度。日志：`/tmp/trade-ops-same-exchange-precision-green.log`。
- 全量：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test` 退出 0，包含 TypeScript build；`tests 2690`、`pass 2690`、`fail 0`、`skipped 0`。日志：`/tmp/trade-ops-same-exchange-precision-full.log`。`git diff --check` 退出 0，无输出。
- 路径复核：`src/main.ts::defaultGatewayFactory` → `CcxtExchangeGateway` 构造器 → `createConfiguredCcxtExchange` → CCXT `parseNumber` / `safeBalance` / `safeTicker` / `safeOrder` → gateway `decimalString` 与 `quantityRules` / `normalizeOrder` → `PreflightService.runOrdered` 及共享资金比较。`revalidatePendingStrategy`、`HedgeLoopService.create` / `nextPreview` / `confirmBatch` 复用同一预检；原有完整执行及对账测试由全量验证覆盖。市场规则、账户设置接受字符串数值，订单数量仍按 `contractSize` 精确换算。
- 补充独立审查：新 reviewer 显式指定 `gpt-6.1-sol` / `xhigh`，启动后核验实际会话一致，再开始只读审查。未发现有具体证据的 Critical、Important 或 Minor 问题。独立复跑指定测试退出 0，32/32 通过；另用固定 Node 的 `node --input-type=module` heredoc 执行真实市场 parser → gateway 规则/量化/账户设置 → CCXT `createOrderRequest` 的本地合成检查，退出 0，16 组通过，关键输出 `localRequests=16; networkAttempts=0; no submit methods called`。该一次性脚本未另存文件，其正文与输出保留在会话工具记录中；持续回归由仓库测试承担。详见本地审查记录 `.superpowers/sdd/precision-fix-review.md`。
- 本轮一致性检查：会话决策、spec/plan 内部、实现及调用方、配置、使用文档五个维度均通过。旧审查已标注历史适用性与后续精度缺口；无新增依赖、环境变量、schema 或公共字段。
- 本轮计划核销：重读完整计划，共 24 项；核销前 23 项已勾选，本次新增勾选收尾项 1 项，剩余 0 项。修复收尾时保留 `feat/same-exchange-hedging` 和当前 worktree 的未提交修改，尚未合并、推送或发布；验证均离线。
- 后续集成授权：2026-10-19 用户另行要求“合并到 main”，授权本地提交和合并。合并前重跑普通 `npm test` 退出 0，2690 项通过、0 失败、0 跳过，日志 `/tmp/trade-ops-same-exchange-premerge.log`；合并后在本地 main 验证，不执行远端推送或发布。早期未跟踪设计草稿与本地审查证据已校验备份到主目录 `.superpowers/backups/same-exchange-hedging-20261019/`，其中 `early-main-specs/` 保存两份原草稿、`review-records/` 保存六份本地审查记录；原 `.superpowers/sdd/precision-fix-review.md` 的合并后归档位于该备份的 `review-records/precision-fix-review.md`。合并验证成功后清理本任务 worktree。

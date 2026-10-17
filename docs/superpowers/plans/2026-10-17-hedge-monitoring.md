# 对冲进度、对账与钉钉报警实施计划

> **执行代理须知：** 必须使用 `executing-plans` 逐任务执行；默认由主代理完成。只有用户另行明确要求时才采用 `subagent-driven-development`，并遵守项目模型核验规则。所有步骤用复选框跟踪。

**状态：** 已在用户授权的独立 worktree 完成；11 个 Task、57 / 57 项经代码、测试和审查证据核对后勾选。用户随后授权合并到本地 `main`，集成结果见[实施记录](../reports/2026-10-17-hedge-monitoring-verification.md)。
**设计依据：** [已批准规格](../specs/2026-10-17-hedge-monitoring-design.md)及[确认记录](../specs/2026-10-17-hedge-monitoring-design-decision-trace.md)，批准日期 2026-10-17。
**目标：** 持续展示详细对冲状态、双腿进度、日志和完整对账结果，并以页面与钉钉监控完整性异常。
**架构：** 在现有执行路径采集观测，沿用独占 SQLite 保存投影、事件、报警及 outbox；只读 API 提供独立监控页。独立本地报警扫描与单实例通知发送器负责判定、C 退避和积压摘要，不增加交易调用。
**技术栈：** Node >=20、TypeScript 沿用锁文件、Fastify 5.x、better-sqlite3 12.x、decimal.js 10.x、Pino、原生 HTML/CSS/JavaScript、node:test；钉钉使用内置 fetch/AbortController/node:crypto，无新增 npm 依赖。

## 全局约束与执行规则

- 遵守 `AGENTS.md`、`docs/standards/code-rules.md` 及适用 skills；本计划只落实已批准设计，不预写生产实现。
- 绝不读取真实 credentials、真实 `.env` 或业务 SQLite；绝不调用真实交易所 API，包括公共行情；绝不真实发送钉钉。
- 所有测试使用 fake gateways、fake sender、合成环境及临时/in-memory SQLite；process checks 在 exchange access 前失败；不运行 `npm start` 或生产入口。
- 终态和补 GTC 仍只由完全对账授权；保持原角色、数量、精度、CAS、一次 GTC、执行锁、只查询恢复规则；不新增取消、重开、补发交易或幂等写 API。
- 数量以十进制字符串传输，未知不是零；匹配率向下保留两位，不能代替完成判定；只有适用完整报告才显示绿色成功。
- 刷新为请求结束后 5 秒、10 秒整体超时，串行；隐藏暂停、恢复立即刷新。API 不查所、不写业务表，不改变 `/api/status`、`/health/ready` 语义。
- C 间隔为 10 秒、30 秒、1 分钟、2 分钟、5 分钟、15 分钟、30 分钟，之后每 30 分钟，无自动截止；0—20% 抖动，永久错误待修复。
- 请求起点至少相隔 6.1 秒；429/410100 全通道冷却至少 10 分钟，采用更长有效 Retry-After；有发送历史时重启先等 60 秒并继续有效冷却。
- 发送前确认持久意图及 attempt；网络等待不持有事务；未知可能重复；消息冻结，摘要新 ID 关联替代且继承退避，绝不把替代项记作已接收。
- 按每个场景单独进行红灯→最小实现→绿灯；先记录失败命令/状态/关键输出。类型缺失先建立签名空壳，运行时红灯必须由业务断言失败证明，不能把编译错误冒充行为测试。
- 实施前使用 `using-git-worktrees` 确保隔离；保留现有未提交和并行任务改动。当前 schema 为 v3，执行时先复核基线，不能覆盖其他任务的新 schema。
- 每个任务绿灯后审查指定文件/符号和差异；提交遵循用户授权，不自动 push/merge。后文命令保留执行要求，实际红绿结果和最终证据见[实施记录](../reports/2026-10-17-hedge-monitoring-verification.md)。

## 文件职责与依赖

| 新文件/修改范围 | 职责 | 首次任务 |
| --- | --- | --- |
| `src/monitoring/hedge-monitoring-types.ts`、`hedge-monitoring-projection.ts` | 观测、报告、公开模型及数量/阶段投影 | 1 |
| `src/monitoring/hedge-progress.ts`、`hedge-observation.ts` | 事实阶段/每单进度与不会改变交易控制流的动作观测辅助函数 | 1、3、4 |
| `src/monitoring/hedge-monitoring-read-model.ts`、`src/storage/hedge-monitoring-validation.ts` | 只读分页/公开投影与持久化运行时验证 | 2、8 |
| `src/storage/hedge-monitoring-schema.ts`、`sqlite-hedge-monitoring-repository.ts` | 四类表、版本校验、事务写及只读查询 | 2 |
| `src/monitoring/hedge-monitoring.ts` | 当前动作、报告、降级和观测事务；独立本地扫描 | 3、5 |
| `src/strategy/confirmation-service.ts`、`hedge-coordinator.ts`、`order-monitor.ts` | 真实执行动作与调度观测 | 3 |
| `src/strategy/hedge-reconciliation.ts`、`hedge-reconciliation-evidence.ts` | 每轮、每单检查证据及适用报告 | 4 |
| `src/monitoring/hedge-alert-policy.ts` | 已批准阈值、异常键、恢复与通知事件决策 | 5 |
| `src/config/dingtalk-config.ts`、`src/notifications/dingtalk-client.ts` | 三项配置、一次加签请求及严格结果解析 | 6 |
| `src/notifications/notification-policy.ts`、`notification-dispatcher.ts` | 退避、全局冷却、摘要、领取/完成与恢复 | 7 |
| `src/notifications/notification-payload.ts` | 固定字段、转义及有长度说明的通知业务摘要 | 7 |
| `src/http/hedge-monitoring-routes.ts`、`src/http/server.ts` | 新路由与严格公开投影；复用既有安全边界 | 8 |
| `public/hedges.html`、`hedges.js`、`hedges.css`；现有首页/状态页及 `public/styles.css` | 监控页及入口导航、定位链接 | 9 |
| `src/main.ts`、`src/logging/logger.ts`、`src/errors/error-evidence.ts` | 组合/关停、配置注入及敏感信息保护 | 6、10 |
| `tests/support/hedge-monitoring-fixture.ts` | 共享临时库、fake gateways、可暂停调用和 fake clock | 3 |
| `README.md`、`docs/usage/operator-guide.md`、`.env.example` | 使用、限制、部署占位配置与故障说明 | 10 |

依赖按任务 1→2→3→4→5→6→7→8→9→10→11 顺序落实；不将配置、脚手架或文档拆成独立空任务。文件表中同目录简写的路径须与任务内完整路径一致。

实施适配说明：为控制职责，将阶段、观测辅助、只读模型、持久校验和消息摘要拆到上表文件。现有 schema 定义仍在 `sqlite-strategy-repository.ts` 内，先校验/迁至 v3，再事务升至 v4，未修改无关 `schema.ts`。计划代码块是用例形态示意；可暂停查回、outbox 触发器、fake sender、HTTP inject、服务工厂等能力由共享 fixture 加各测试内局部组合实现，不为没有复用的动作创建空 helper。原 `tests/strategy/*`、`hedge-opening.test.ts` 与日志/错误测试作为回归运行，新增观测断言集中在 `tests/monitoring/*`、`tests/http/*`、`tests/acceptance/*` 和现有 `tests/main.test.ts`。`claimDue` 返回带 attempt 的 OutboxNotification；`recordAttemptResult` 明确接收通知 ID、attempt ID、结果、完成时间和抖动源。上述组织调整不改变范围或验收；逐项证据见实施记录。鉴权修复等值标记、数量已核实但报告未完整的口径按规格 §5/§9.5 落实。

## Task 1：公开观测合同与精确数量投影

**文件：** 新建 `src/monitoring/hedge-monitoring-types.ts`、`src/monitoring/hedge-monitoring-projection.ts`、`tests/monitoring/hedge-monitoring-projection.test.ts`。
**接口：** 导出 `projectQuantities(spotBase: string | null, contractBase: string | null, complete: boolean): QuantityView`，字段为 `spotBase/contractBase/matchedBase/residualBase/matchingPercent/direction`；未知派生字段为 null，双零比例为 null。导出 `reportApplies(report: ReconciliationReport, strategy: StrategyRecord, orders: readonly StrategyOrderRecord[]): boolean`。
**合同：** `ReconciliationReport` 含 `id/strategyId/startedAt/completedAt/strategyState/evidenceRevision/checks/result/complete/quantities`；result 沿用 `ReconciliationResult`。checks 每项含 `check/role/status/expected/actual/evidence`，覆盖规格 §5 七项；status 限 `PASSED/FAILED/NOT_RUN/NOT_APPLICABLE`，页面对应通过/未通过/未执行/不适用，附完整脱敏证据。evidenceRevision 由角色、请求、提交结论、快照及状态的规范值生成，不能仅看时间。
**观测端口：** 导出 `HedgeObservation` 判别联合，种类为 `action_started/action_finished/reconciliation/monitor_cycle/gap`；共同字段 `strategyId/occurredAt`，动作含 `actionId/role/step`，报告含 report。`HedgeObserver = (observation: HedgeObservation) => void`，不授予交易动作。

- [x] 先写数量及证据适用性红灯，至少包含以下独立手算用例：

```ts
test('市价差额加部分 GTC 后仍有 0.3 BTC 待对冲', () => {
  const view = projectQuantities('1', '0.7', true);
  assert.equal(view.residualBase, '0.3');
  assert.equal(view.matchingPercent, '70.00');
  assert.equal(projectQuantities('1', null, false).residualBase, null);
});
```

- [x] 运行 `npm run build && node --test dist/tests/monitoring/hedge-monitoring-projection.test.js`；预期非零，业务断言揭示缺失投影。
- [x] 实现十进制数量/比例、三模式阶段和主状态映射；保留报价币预算、contractSize 已归一化来源、超过目标及非零残差不足 0.01% 的情况。
- [x] 增加双零、0.9/0.9 对目标 1、超长精度、已知部分快照/未知、报告状态/订单任一改变/终态缺报告用例；不能修改全局 Decimal 精度影响交易路径。
- [x] 重跑上述命令，预期退出 0；审查 `projectQuantities/reportApplies` 与规格 §3—5，一次通过后进入任务 2。

## Task 2：严格 schema 迁移与观测事务

**文件：** 新建 `src/storage/hedge-monitoring-schema.ts`、`src/storage/sqlite-hedge-monitoring-repository.ts`、`tests/storage/sqlite-hedge-monitoring-repository.test.ts`；修改 `src/storage/schema.ts`、`src/storage/sqlite-strategy-repository.ts`、`tests/storage/sqlite-repository.test.ts`。
**接口：** `SqliteHedgeMonitoringRepository(database, clock)` 复用原连接；提供 `commitObservation(write: MonitoringWrite): void`、`snapshot(strategyId: string): MonitoringSnapshot | null`。write 含 snapshot、追加 events，以及任务 5 定义的 alert/outbox 变化，全部同事务。snapshot 含 report、最近完整检查、覆盖标记、当前阻塞与阶段时间。

- [x] 在合成 v1/v2/v3 库、空库及陌生 schema 上先写迁移红灯；验证与资金费率仓储先后初始化均兼容、四张表、索引/约束/触发器、已有历史保留、失败回滚及 foreign_keys 恢复。

```ts
test('新库具备四类持久观测表', () => {
  const db = new Database(':memory:');
  try {
    new SqliteStrategyRepository(db);
    for (const table of ['hedge_monitoring_snapshots', 'hedge_monitoring_events', 'hedge_alerts', 'hedge_notification_outbox'])
      assert.ok(db.prepare('SELECT name FROM sqlite_schema WHERE name = ?').get(table), table);
  } finally { db.close(); }
});
```

- [x] 运行 `npm run build && node --test dist/tests/storage/sqlite-hedge-monitoring-repository.test.js dist/tests/storage/sqlite-repository.test.js dist/tests/storage/sqlite-funding-rate-repository.test.js`；预期新表/原子性断言失败。
- [x] 当前 v3 严格验证后迁移至下一版本，更新 fresh schema、metadata、对象白名单和旧版本识别；历史终态写“上线前无报告”，活跃任务适用新要求；不新增第二连接或重置旧表。
- [x] 写快照/事件的原子事务，复用 order_events 的证据引用；监控事件追加不可变、ID 单调；相同业务证据只刷新最近观察，通知尝试每次留痕。模拟投影写后抛错证明事务全部回滚。
- [x] 重跑上述命令预期退出 0；审查 schema 函数、`commitObservation` 与规格 §6 的崩溃窗口，提交未知不得对外发送。

## Task 3：执行中动作先于网络等待发布

**文件：** 新建 `src/monitoring/hedge-monitoring.ts`、`tests/monitoring/hedge-monitoring.test.ts`、`tests/support/hedge-monitoring-fixture.ts`；修改 `src/strategy/confirmation-service.ts`、`src/strategy/hedge-coordinator.ts`、`src/strategy/order-monitor.ts` 及 `tests/strategy/confirmation-service.test.ts`、`tests/strategy/hedge-coordinator.test.ts`、`tests/strategy/order-monitor.test.ts`。
**接口：** `HedgeMonitoring.observe: HedgeObserver`、`currentActions(strategyId: string): readonly CurrentAction[]`、`health(): MonitoringHealth`；动作字段包含 id、步骤、角色、开始/最近观察时间、耗时及等待原因。三类构造器追加可选 observer，默认保持既有行为；observer 故障必须可见但不能抛回交易控制流。MonitoringHealth.status 限 `READY/DEGRADED`；全局周期事件的 strategyId 为 null，任务事件必须有策略 ID。
**测试夹具：** `monitoringFixture()` 只组装真实仓储/策略服务和 fake gateways；暴露 `strategyId/coordinator/monitoring` 及 `close(): Promise<void>`，`pauseSubmission(role)` 返回 `{ entered: Promise<void>, release(): void }`。后续任务按需增加存储读取、时钟和 HTTP 注入能力，不引入生产测试开关。

- [x] 在 fixture 中用可控 Promise 暂停 fake 提交，先写“执行 Promise 未完成时动作可读”的红灯：

```ts
test('提交尚未返回时现货腿已经显示提交中', async (t) => {
  const f = monitoringFixture(); t.after(f.close);
  const gate = f.pauseSubmission('SPOT_MARKET');
  const running = f.coordinator.confirmAndExecute(f.strategyId);
  await gate.entered;
  try { assert.ok(f.monitoring.currentActions(f.strategyId).some(a => a.role === 'SPOT_MARKET' && a.step === 'SUBMITTING')); }
  finally { gate.release(); await running; }
});
```

- [x] 运行 `npm run build && node --test dist/tests/monitoring/hedge-monitoring.test.js dist/tests/strategy/confirmation-service.test.js dist/tests/strategy/hedge-coordinator.test.js dist/tests/strategy/order-monitor.test.js`；预期当前动作断言失败。
- [x] 在确认复检、执行调度、账户/价格守卫、预算/准备、原子规划、每腿提交及 GTC 步骤真实进入时发 start，await 前发布；退出分支分别 finish 为成功/失败/等待；不同腿独立 actionId。
- [x] 持久重要开始/结束，重复轮次只更新当前观测；监控写失败标记降级和覆盖缺口，不能重复交易；重启旧动作标中断待核实。补并发错位、短步骤回看、未发生的后续阶段不启动用例。
- [x] 重跑上述命令预期退出 0；比较加入 observer 前后 fake 提交/查单次数、订单角色及状态，必须一致。

## Task 4：逐单对账报告与终态证明

**文件：** 修改 `src/strategy/hedge-reconciliation.ts`、`src/strategy/hedge-reconciliation-evidence.ts`、`src/monitoring/hedge-monitoring.ts`；扩展 `tests/strategy/hedge-reconciliation.test.ts`、`tests/monitoring/hedge-monitoring.test.ts` 及共享夹具。
**接口：** 两个对账类追加 observer；沿用 run/collect 的业务返回。每个真实查回/核对发独立动作，run 全部出口产生带证据适用性的 report；`SqliteHedgeMonitoringRepository.snapshot` 提供最新持久报告，currentActions 提供当前轮进度。

- [x] 增加“一腿失败仍收集另一腿”“逐单计数/未通过项”“终态 observed_state 不刷新成功时间”及 pending/waiting_gtc/awaiting_market_submission 红灯；夹具暂停查回而非直接设置最终状态。夹具增加 `planConcurrentOrders(): void`（通过真实仓储规划两市价单并布置 fake 快照）、`failLookup(role): void`、`reconciliation/store/repository`，失败仅发生在 fake 网关。

```ts
test('查回第一腿失败仍展示另一腿已验证事实', async (t) => {
  const f = monitoringFixture(); t.after(f.close);
  f.planConcurrentOrders(); f.failLookup('SPOT_MARKET');
  await f.reconciliation.run(f.strategyId);
  const report = f.store.snapshot(f.strategyId)!.report!;
  assert.equal(report.complete, false);
  assert.ok(report.checks.some(c => c.role === 'CONTRACT_MARKET' && c.status === 'PASSED'));
  assert.equal(f.repository.getStrategy(f.strategyId).state, 'EXECUTING');
});
```

- [x] 运行 `npm run build && node --test dist/tests/strategy/hedge-reconciliation.test.js dist/tests/monitoring/hedge-monitoring.test.js`，预期缺报告或覆盖不足导致失败。
- [x] 在 collector 现有逐单遍历中保存各项结果，不改变 firstPending 的交易决策，不新增查询；run 的角色/身份、落库、数量、订单状态、残差、状态写入事实组成报告。
- [x] 绑定完整规范化证据及实际持久状态；CAS 失败/observed_state 不补造完整证明。增加监控缺报告、晚到终态矛盾、双零失败、合法 0.9/0.9、顺序/并发 GTC 跳过及守卫独立阻塞用例。
- [x] 重跑上述命令及任务 3 的策略测试，预期退出 0；审查 `collect/run/transition`，所有终态/GTC 授权仍需原完整对账，不重开终态。

## Task 5：报警生命周期与原子入队

**文件：** 新建 `src/monitoring/hedge-alert-policy.ts`、`tests/monitoring/hedge-alert-policy.test.ts`；修改 `src/monitoring/hedge-monitoring.ts`、`src/monitoring/hedge-monitoring-types.ts`、`src/storage/sqlite-hedge-monitoring-repository.ts` 及其测试。
**接口：** `evaluateAlerts(facts: AlertFacts, previous: readonly HedgeAlert[], policy: MonitoringPolicy): AlertMutation[]`；facts 由持久策略/订单/报告/守卫/检查时间构成；policy 固定提供规格 §7 全部可配置默认阈值。`HedgeMonitoring.scanOnce(): void/start(): void/stop(): Promise<void>` 仅读本地事实。
**通知合同：** `OutboxNotification` 含 id、alertId、kind、sequence、frozenPayload、status、attemptId、retryChainId、failureCount、firstPendingAt、nextAttemptAt、supersededBy、覆盖事件及诊断；状态限 PENDING/SENDING/DELIVERED/UNKNOWN/BLOCKED。扩展 `MonitoringWrite`，事务包含报警变化与新通知。

- [x] 每条规则在阈值前 1ms/正好/后 1ms 测试：30 秒待查证/守卫阻塞、超过 60 秒无进展、GTC 5/15 分钟、超过 30 秒活跃检查缺失；精确遵守“持续达到”与“超过”的差别。

```ts
test('报警入队失败不能只提交报警变化', async () => {
  const f = monitoringFixture();
  try {
    f.planConcurrentOrders(); f.failLookup('SPOT_MARKET');
    await f.reconciliation.run(f.strategyId); f.advance(30_000);
    const before = f.store.alerts();
    f.failOutboxWrite(); f.monitoring.scanOnce();
    assert.deepEqual(f.store.alerts(), before);
    assert.equal(f.monitoring.health().status, 'DEGRADED');
  } finally { await f.close(); }
});
```

- [x] 运行 `npm run build && node --test dist/tests/monitoring/hedge-alert-policy.test.js dist/tests/monitoring/hedge-monitoring.test.js dist/tests/storage/sqlite-hedge-monitoring-repository.test.js`，预期规则或事务断言失败。
- [x] 以稳定 `(strategyId, ruleCode, role/check)` 维持持续异常，升级/恢复/再发生按原规格记录；独立每 5 秒 scan，不挂在某任务查单之后；写失败保留降级且不清旧报警。
- [x] 覆盖非零敞口受阻立即严重、FAILED 默认警告/正残差严重、完整性冲突、缺报告历史兼容、同源主因、重启/回拨不重置、已恢复需对应证据及终态未处置保持活动；首次/升级/恢复/提醒本地防重。夹具增加 `advance(ms): void`、`failOutboxWrite(): void`（在真实事务执行写语句处触发失败），store 暴露 `alerts(): readonly HedgeAlert[]`。
- [x] 重跑上述命令预期退出 0；审查 `evaluateAlerts/scanOnce/commitObservation`，网络和交易调用次数均为零。

## Task 6：钉钉单次协议、配置与脱敏

**文件：** 新建 `src/config/dingtalk-config.ts`、`src/notifications/dingtalk-client.ts`、`tests/config/dingtalk-config.test.ts`、`tests/notifications/dingtalk-client.test.ts`；修改 `src/logging/logger.ts`、`src/errors/error-evidence.ts` 及对应测试。
**接口：** `loadDingtalkConfig(env: NodeJS.ProcessEnv): DingtalkConfig` 读取 `TRADING_DINGTALK_ACCESS_TOKEN/TRADING_DINGTALK_SECRET/TRADING_DINGTALK_AT_ALL_ON_CRITICAL`，返回 READY/NOT_CONFIGURED/BLOCKED；READY 含 `accessToken/secret/atAllOnCritical`，敏感项只供发送器内存使用；测试合成常量在本测试文件定义。`DingtalkClient.send(payload: FrozenNotificationPayload): Promise<DingtalkAttemptResult>`；构造 options 注入 fetch、时钟和 secretProvider。result 区分明确接收、明确拒绝、未知，含 HTTP/errcode/脱敏响应证据与阻塞/冷却原因，不内建重试。

- [x] 合成 key/timestamp 用独立 Python hmac 向量写加签红灯；fake fetch 每次只捕获一次请求，不提供真实联网实现。

```ts
test('HTTP 200 限流业务码不是接收成功', async () => {
  let calls = 0;
  const client = new DingtalkClient({ config: { status: 'READY', accessToken: 'synthetic-token', secret: 'synthetic-secret', atAllOnCritical: false }, nowMs: () => 0,
    fetch: async () => { calls++; return new Response('{"errcode":410100,"errmsg":"rate limited"}'); } });
  const result = await client.send({ title: '合成报警', text: '任务 fake-1', atAll: false });
  assert.equal(result.kind, 'REJECTED'); assert.equal(calls, 1);
});
```

- [x] 运行 `npm run build && node --test dist/tests/config/dingtalk-config.test.js dist/tests/notifications/dingtalk-client.test.js dist/tests/errors/error-evidence.test.js dist/tests/logging/logger.test.js`；预期严格业务码/签名/脱敏用例失败。
- [x] 实现固定官方主机、每次重签及一次编码、10 秒含 body 的整体超时、证书校验和禁止重定向；严格仅 2xx＋JSON＋0/"0" 成功；保留原错误和原因链，按规格 §9.4 分类，不猜测上游未接收。
- [x] 验证三项配置及单项缺失/非法布尔值不阻止交易恢复；token/secret/sign/凭证 URL 覆盖 HTTP query/body、message/cause 和持久证据。增加字符串零、畸形/非法返回、5xx/429/-1、响应体挂起、配置错误零调用用例。
- [x] 上述命令绿灯后审查 `send/loadDingtalkConfig/configuredSecretValues/redactEvidenceText`；合成向量和 fake 请求不冒充真实投递。

## Task 7：C 退避、未知恢复与当前状态摘要

**文件：** 新建 `src/notifications/notification-policy.ts`、`src/notifications/notification-dispatcher.ts`、`tests/notifications/notification-dispatcher.test.ts`；修改 `src/monitoring/hedge-monitoring-types.ts`、`src/storage/sqlite-hedge-monitoring-repository.ts`、`tests/storage/sqlite-hedge-monitoring-repository.test.ts`、`tests/support/hedge-monitoring-fixture.ts`。
**接口：** `retryDelayMs(failureCount: number, random: () => number): number`；`NotificationDispatcher.runOnce(): Promise<void>/start(): void/stop(): Promise<void>`，注入 store、单次 sender、wall/monotonic clocks、random 和定时器。仓储新增 `claimDue(now): ClaimedNotification | null`、`recordAttemptResult(attemptId, result): void`、`coalesce(alertId): void`；每个动作自身事务并校验身份/修订。

- [x] 先核对退避独立序列，fake clock 覆盖每一边界及超过 24 小时；集成用真实临时库和 fake sender 触发异常，不直接把 row 改 UNKNOWN 来冒充响应丢失。

```ts
test('C 封顶间隔后持续尝试且没有次数截止', () => {
  const expected = [10_000, 30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000, 1_800_000];
  assert.deepEqual(expected.map((_, i) => retryDelayMs(i + 1, () => 0)), expected);
  assert.equal(retryDelayMs(1000, () => 0), 1_800_000);
});
```

- [x] 运行 `npm run build && node --test dist/tests/notifications/notification-dispatcher.test.js dist/tests/storage/sqlite-hedge-monitoring-repository.test.js`；预期到期/未知/合并断言失败。
- [x] 实现发送前持久领取、attempt 事件、单实例串行、全局 6.1 秒和 10 分钟限流冷却、有效 Retry-After；同报警摘要/重启继承失败次数和 nextAttemptAt，其他报警不受单项退避阻塞。
- [x] 实现冻结参数和同报警当前摘要：新 ID＋明确覆盖范围＋原项 supersededBy 同事务，未尝试/未知事实保留；发生→升级→恢复积压只发当前摘要，恢复后复发单独报警，监控过期不假称恢复。摘要仅在事实变化时产生，修订冲突重核对，永久错误先修复。
- [x] 覆盖 SENDING 不抢占、旧进程未退出不接替、停止调度不等于取消、UNKNOWN 重启续试、意图提交未知零发送、成功保存失败仅保存不重发、进程崩溃丢成功证据可能重复、迟到结果不覆盖已接收；未知原项不无限阻塞新摘要。
- [x] 重跑上述命令预期退出 0；逐项核对规格 §9.3—9.7 和 §10 的存储、限流、汇总及故障矩阵，页面数据分别保留当前积压与历史未知。

## Task 8：只读 API、分页与公开健康

**文件：** 新建 `src/http/hedge-monitoring-routes.ts`、`tests/http/hedge-monitoring.test.ts`；修改 `src/http/server.ts`、`src/monitoring/hedge-monitoring-types.ts`、`src/monitoring/hedge-monitoring.ts`、`src/storage/sqlite-hedge-monitoring-repository.ts`、`tests/support/hedge-monitoring-fixture.ts`。
**接口：** `registerHedgeMonitoringRoutes(app: FastifyInstance, monitoring: HedgeMonitoring): void`；服务增加 `list(query): MonitoringListPage/detail(strategyId): MonitoringDetail/events(strategyId, query): MonitoringEventPage/alerts(query): AlertPage`，同步一致读取，具体公开字段按规格 §8。BuildServerDependencies 追加可选 monitoring；缺失返回明确不可用，不能健康空响应。

- [x] 注册顺序、严格参数、全部四路由和只读红灯；fixture 添加仅使用 `server.inject` 的 HTTP 服务、网关调用计数与数据库 total_changes 观测。

```ts
test('监控 GET 不访问交易所或写库', async (t) => {
  const f = monitoringFixture(); t.after(f.close);
  const before = f.database.prepare('SELECT total_changes() AS n').get();
  const response = await f.server.inject({ url: '/api/hedges/monitoring', headers: { host: '127.0.0.1:3000' } });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(f.gatewayCalls(), { submit: 0, lookup: 0 });
  assert.deepEqual(f.database.prepare('SELECT total_changes() AS n').get(), before);
});
```

- [x] 运行 `npm run build && node --test dist/tests/http/hedge-monitoring.test.js dist/tests/http/server.test.js dist/tests/http/runtime-status.test.js`，预期新路由/字段/只读断言失败。
- [x] 静态路由先于 :id；白名单字段、数量字符串/明确空值、状态枚举、limit 默认 50/上限 100、query 长度和绑定筛选/上界的游标；列表摘要不扫描全部历史，事件来源/ID 固定上界。
- [x] 响应包含主状态、独立动作、两腿/订单、本轮检查计数/报告、报警和通知健康；存储损坏不聚合成正常计数，报告不适用不绿灯；复用 Host/Origin/CSP/no-store 和结构化错误及 method/path/query/body 脱敏日志。
- [x] 重跑上述命令预期退出 0；验证跨页边界/动态刷新去重/坏游标/全局摘要及原接口合同保持。

## Task 9：监控页、详细过程与通知日志

**文件：** 新建 `public/hedges.html`、`public/hedges.js`、`public/hedges.css`、`tests/http/hedge-monitoring-ui.test.ts`；修改 `public/index.html`、`public/app.js`、`public/status.html`。
**接口：** 页面使用任务 8 四路由和 `?id=`；包含摘要/报警、分页任务表、固定主状态、当前动作条、双腿卡、对账报告及事件/通知尝试时间线。新 UI 测试沿用 `tests/http/status-ui.test.ts` 的 VM＋fake DOM 方法，定义本文件内 `monitoringPage(data)` 返回 text/refresh/select/clock/fetch 控制；data 是合成完整响应的覆盖字段，helper 补齐任务 8 严格合同，不放松生产校验；禁止 DOM innerHTML。

- [x] 先写 EXECUTING/WAITING_HEDGE 无报警也展示详情、GTC 部分成交、短步骤回看、查询失败不隐藏另一腿、摘要/未知通知详情红灯。

```ts
test('等待 GTC 是可见的对冲中状态', async () => {
  const page = await monitoringPage({ state: 'WAITING_HEDGE', spotBase: '1', contractBase: '0.7', residualBase: '0.3' });
  assert.match(page.text('hedge-state'), /对冲中.*GTC/);
  assert.match(page.text('hedge-residual'), /0\.3/);
  assert.doesNotMatch(page.text('hedge-state'), /对冲完整/);
});
```

- [x] 运行 `npm run build && node --test dist/tests/http/hedge-monitoring-ui.test.js dist/tests/http/status-ui.test.js`，预期新页面/状态/轮询断言失败。
- [x] 实现列表筛选/定位/分页与独立详情、阶段轨道、每腿/订单、预算和累计成交、当前对账进度及最后可信报告时间；textContent 渲染证据，UTC API 时间按用户时区显示并标注。
- [x] 实现请求完成后 5 秒、10 秒整体超时、串行/隐藏暂停/恢复即刷/切换任务取消；旧响应不能覆盖新选择。断网保留最后可信内容并覆盖过期标记，不能继续展示当前绿色健康。
- [x] 增加首页/状态页入口和确认受理后查看任务链接；未知数量不为零、匹配率不为完成率；显示尝试次数、错误证据、nextAttemptAt、历史未知、已汇总替代及重复风险；上述命令绿灯后审查纯文本渲染与 API 一致性。

## Task 10：组合、关停与操作文档

**文件：** 修改 `src/main.ts`、`tests/main.test.ts`、`tests/support/runtime-status-fixture.ts`、`tests/support/hedge-monitoring-fixture.ts`、`README.md`、`docs/usage/operator-guide.md`、`.env.example`。
**接口：** ServiceComposition/RunnableComposition 增加监控与发送器 lifecycle；ComposeServiceOptions 增加 `hedgeMonitoringFactory/notificationDispatcherFactory/dingtalkFetch` 注入，沿用现有工厂模式，测试不构造真实 sender。配置仅三项已批准钉钉环境变量，阈值通过 MonitoringPolicy 可配置且 API 返回生效值。夹具增加 `startService(): Promise<void>`（调用 composeService/startService、全部工厂为 fake，listen 仅 ready）、`notificationHealth()/senderCalls()/servicePhase()`，close 等待所有生命周期结束再关库。

- [x] 先写 ownership→schema→观测→恢复/扫描/发送→HTTP 的启动和逆向资源收尾红灯；任何启动部分失败都停止已启动调度再关库，原订单恢复不受钉钉未配置/非法配置影响。

```ts
test('未配置钉钉也能启动且不会请求外网', async (t) => {
  const f = monitoringFixture(); t.after(f.close);
  await f.startService();
  assert.equal(f.notificationHealth().status, 'NOT_CONFIGURED');
  assert.equal(f.senderCalls(), 0);
  assert.equal(f.servicePhase(), 'running');
});
```

- [x] 运行 `npm run build && node --test dist/tests/main.test.js dist/tests/http/runtime-status.test.js dist/tests/storage/sqlite-process-owner.test.js`，预期新生命周期/清理断言失败。
- [x] 在取得现有独占连接后构造同库监控仓储；先接 observer，再允许交易恢复；报警扫描/发送独立运行，不因本地读取启动新的查所；恢复旧动作/报警/attempt 并保留覆盖缺口。
- [x] 关停先停领取新通知/扫描，等待在途整体超时并保存证据，原订单监控按既有规则停止，所有数据库使用者结束后才关库；聚合错误不吞原失败，不用超时锁接替旧进程。
- [x] 更新占位配置、专用群机器人加签、阈值/提醒、C 重试/重复风险/当前摘要、页面时效、历史报告、故障诊断和外部探活限制；不生成手机端不可用的本地链接，不开放公网监听。
- [x] 上述命令及任务 6 的配置/脱敏测试绿灯；验证说明使用任务 ID、示例无真实凭证，README 现有命令与行为相符。

## Task 11：验收闭环与交付证据

**文件：** 新建 `tests/acceptance/hedge-monitoring.test.ts`；扩展 `tests/acceptance/hedge-opening.test.ts`、`tests/acceptance/quote-budget.test.ts`；新增 `docs/superpowers/reports/2026-10-17-hedge-monitoring-verification.md` 记录真实执行结果。
**接口：** 使用任务 3—10 共享 fixture 的 fake gateway、fake sender、可控时钟及 inject/VM；通过真实执行流程观察，禁止把直接设置终态/UNKNOWN 当成崩溃恢复证据。夹具增加 `executeToWaitingGtc(): Promise<void>`（真实协调器＋fake 委托/快照）、`submissionCount(): number`、`senderTimeoutAfterAccept(): void`（fake 接收后抛超时）、`advanceToNextNotification(): void`、`notificationHistory()`，分别计数真实 fake 调用和持久尝试记录。

- [x] 按下列覆盖表补跨模块红灯：三模式正常/部分成交/单腿失败、报告缺口及写冲突、挂起查单期间 API 可读且扫描报警、通知故障不增加交易调用、发生→升级→恢复→钉钉恢复只发送当前摘要。

```ts
test('通知重试不重下订单', async (t) => {
  const f = monitoringFixture(); t.after(f.close);
  await f.executeToWaitingGtc(); f.advance(300_000); f.monitoring.scanOnce();
  const before = f.submissionCount();
  f.senderTimeoutAfterAccept(); await f.dispatcher.runOnce();
  f.advanceToNextNotification(); await f.dispatcher.runOnce();
  assert.equal(f.submissionCount(), before);
  assert.ok(f.notificationHistory().some(e => e.status === 'UNKNOWN'));
});
```

- [x] 先记录新增验收命令 `npm run build && node --test dist/tests/acceptance/hedge-monitoring.test.js` 的预期业务红灯，再修复对应模块并见到绿灯，不能削弱断言迎合实现。
- [x] 最终运行 `npm run build`、`npm test`、`git diff --check`，逐条记录退出状态、关键输出/用例数和边界；若工具缺失按适用验证 skill 处理，不能跳过或启动生产入口替代。
- [x] 对所有修改的资金/状态/持久化路径按 `high-stakes-implementation-testing` 和 `requesting-code-review` 审查；全计划 final review 按项目规则加载 `affected-path-review`，定位文件和符号。子代理须另有明确授权并满足模型规则，否则主代理完成。
- [x] 完成 `verification-before-completion`、`consistency-check` 和 `post-verification-check`；全部任务有实际证据后才勾选。代码/接口/模板/文档/已批准规格不一致先修复，不提前宣称已完成。

## 规格覆盖与风险核对

| 已批准规格/验收面 | 负责任务 |
| --- | --- |
| §1—2 范围、沿用技术、安全及无既有报警模块 | 1、2、6、10 |
| §3 固定状态、双腿进行中、await 前发布、阶段/短步骤/重启 | 3、4、8、9、11 |
| §4 数量/预算/contractSize/精度/双零及目标差异 | 1、4、9、11 |
| §5 完整对账、证据适用、CAS、observed_state、时效 | 1、4、8、11 |
| §6 四类记录、原子性、业务/观测崩溃窗口、迁移兼容 | 2、3、4、5、7、10、11 |
| §6.1 单腿失败子操作收尾、终态矛盾、独占所有权与关停 | 3、4、7、10、11 |
| §7 全部阈值、独立扫描、稳定键、恢复及历史问题 | 5、10、11 |
| §8 只读/分页/全局计数/校验/安全/请求幂等边界 | 8、9、11 |
| §9.1—9.2 群机器人、摘要内容、降噪/提醒/@及本地链接 | 5、6、7、9、10 |
| §9.3—9.7 持久发送、C、未知重复、限流、摘要/迟到/容量 | 2、5、6、7、9、10、11 |
| §10 全部高风险用例、fake 故障、无真实调用 | 各任务红灯矩阵及 11 |

本计划编制阶段只验证文档结构、文件引用、规格覆盖、接口命名和决策一致性。后续用户已授权 worktree 实施；实际 build/test、合成数据库迁移和审查结果记录在[实施记录](../reports/2026-10-17-hedge-monitoring-verification.md)。始终未启动生产入口或真实外部发送。

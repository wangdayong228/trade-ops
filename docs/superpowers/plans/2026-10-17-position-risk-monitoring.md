# Bitget／OKX 持仓风险监控第一期实施计划

> **执行代理要求：** 使用 `executing-plans` 按任务推进；用户选择代理执行时才使用 `subagent-driven-development`，并遵守 AGENTS.md 的模型要求。本次由主代理在隔离工作树内联执行，8项任务已按批准范围完成，验证及审查证据见[实施审查报告](../reports/2026-10-17-position-risk-monitoring-implementation-review.md)。

**目标：** 在现有 trade-ops 内提供 Bitget 经典账户／OKX 持仓风险页面、持久报警和共用钉钉通知。

**架构：** 独立 CCXT 只读源采集原始字段，纯规则判定后在现有 SQLite 连接中原子保存观察、报警及 outbox。GET 只读本地；共用单发送器负责已确认的 C 退避与当前状态摘要，不进入交易恢复执行链。

**技术栈：** 沿用锁文件 Node/TypeScript/Fastify、CCXT 4.5.68、decimal.js 10.x、better-sqlite3 12.x、Pino、原生页面和 node:test；钉钉用 Node 内置 fetch/crypto，无新增 npm 依赖。

**设计依据：** [持仓风险设计](../specs/2026-10-17-position-risk-monitoring-design.md)；共享通知依据[对冲设计第 9 节](../specs/2026-10-17-hedge-monitoring-design.md)及其相邻 trace 中已确认的 C 与摘要。沿用已批准对冲设计的共享物理表名及迁移入口，按本期设计第 7 节扩展 POSITION_RISK 来源。该句描述实施基线；当前落地结果与验证见[实施审查报告](../reports/2026-10-17-position-risk-monitoring-implementation-review.md)。

## 全局约束

- 不读真实 credentials/真实 `.env`/业务 SQLite，不调用任何真实 exchange API（包括 public），不发送真实钉钉。全部运行验证使用 fake gateways/transport/sender、临时环境与临时或内存 SQLite。
- 所有交易所请求经 CCXT，不新增官方 SDK 或自行维护交易所 HTTP 客户端。CCXT 专用原始方法是已确认接入方式；不得用派生 marginRatio 替代 raw mgnRatio。
- 每家一个已配置账户；Bitget `USDT-FUTURES`、USDT、`assetMode=single`；OKX USDT 线性 `SWAP`、acctLv 2/3/4。模式只读，不沿用必须 hedged 的下单守卫。
- 采集目标10秒、单请求整体5秒、本轮15秒；过期30秒警告/120秒严重；恢复需2轮；页面5秒；成功接收后30分钟持续提醒。
- 通知 C：失败后10秒、30秒、1分钟、2分钟、5分钟、15分钟、30分钟，之后每30分钟，无自动截止；抖动0—20%；全局起点间隔≥6.1秒；429/410100冷却≥10分钟；请求整体10秒；重启有发送历史先等60秒。
- C 可能重复通知；原通知/attempt/冻结参数不可篡改，摘要新 ID 与替代关联原子保存且继承退避。不把本地唯一键冒充上游幂等，不重发交易动作。
- 新查询不触发交易所读取、策略/订单写入或协调器。所有既有完全对账和一次 GTC 规则继续适用。
- 只改任务列出的文件；执行前重读 Git 状态和最新规范。并行任务可能改 `main.ts/server.ts` 等，按最新符号合并，不还原他人改动。提交只包含本任务文件或精确 hunk。
- 每个任务先建立能体现业务风险的失败测试，缺类型时仅补签名空壳；必须观察业务断言红灯，不能把编译错误当成行为验证，再实现并运行该任务检查。计划内代码块是接口/测试约束，不是提前写实现。

## 已知门槛与执行顺序

**G1 移至后续，不阻塞第一期。** 用户已确认 Bitget 全仓先采用 financial 的标记价／预估强平价接近度报警，暂缓 crossedRiskRate 数值报警；ADL、OKX 和 Bitget 逐仓保证金报警保留。该决定不意味着 G1 的字段语义已核实。

全部 8 项任务按调整后的第一期范围验收。crossedRiskRate 不参与本期分类，其暂缓不制造持续故障报警；页面声明账户级保证金率报警未纳入本期，不能显示池整体安全。账户请求仍用于资产模式/保证金币种识别，实际采集故障仍须报警。未来启用全仓保证金率前再补 G1 官方证据、阈值和测试，不借本次计划批准自动扩展。

执行链：Task 1 → Task 2 → Task 3 → Task 4；Task 5 只依赖 Task 3 的投递合同；Task 6 依赖 Task 3/5；Task 7 依赖 Task 3/4/6；Task 8 汇总验收。本计划不安排自主派生代理。

## 文件与职责映射

| 归属 | 新文件 | 修改现有文件 |
| --- | --- | --- |
| 只读风险数据 | `src/position-risk/risk-observation.ts`、`position-risk-source.ts`、`bitget-risk-source.ts`、`okx-risk-source.ts`、`ccxt-risk-source-factory.ts` | 无交易规则变更 |
| 纯规则与配置 | `src/position-risk/risk-policy.ts`、`risk-evaluator.ts`、`src/config/position-risk-config.ts` | 错误枚举按需加领域诊断，复用现有证据链 |
| 持久观察/报警 | `src/monitoring/monitoring-records.ts`、`monitoring-repository.ts`、`src/storage/sqlite-position-risk-repository.ts`；共享 `hedge-monitoring-schema.ts/sqlite-hedge-monitoring-repository.ts` 缺失时按已批准合同建立 | `src/storage/schema.ts`、`sqlite-strategy-repository.ts` 的版本/对象校验；不改变策略/订单业务表及资金费率表语义 |
| 调度与共享限频 | `src/position-risk/position-risk-monitor.ts`、`src/exchanges/ccxt-request-control.ts` | `src/exchanges/ccxt-exchange-gateway.ts`、`src/funding-rates/ccxt-funding-rate-source-factory.ts` 的客户端装配点 |
| 通知协议/投递 | `src/notifications/dingtalk-client.ts`、`notification-policy.ts`、`notification-dispatcher.ts`、`notification-summary.ts`、`src/config/dingtalk-config.ts` | `src/logging/logger.ts`、必要的错误脱敏投影 |
| 页面及入口 | `src/http/position-risk-routes.ts`、`public/position-risk.html`、`position-risk.js`、`position-risk.css` | `src/http/server.ts`、`src/main.ts`、`public/index.html`、`.env.example`、`docs/usage/operator-guide.md` |

共享基础对应关联计划 Task 2/6/7：物理表名、DingtalkClient、loadDingtalkConfig、NotificationDispatcher.runOnce、retryDelayMs 沿用其合同。先执行者建立，后执行者只复用/扩展；执行时同步两计划中共享任务的实际完成证据，不能各自领取创建第二份实现。

测试文件与上述职责同名，放在 `tests/position-risk/`、`tests/monitoring/`、`tests/notifications/`、`tests/config/`、`tests/http/`、`tests/exchanges/`、`tests/storage/`；共用合成 fixture 放在 `tests/support/position-risk-fixtures.ts`、`fake-notification-sender.ts`、`fake-risk-clock.ts`。fake风险来源内联于各测试，无独立 `fake-position-risk-source.ts`。不新增另一个测试框架。

## Task 1：绑定 CCXT 原始读取合同并验证数据身份

**文件：** 映射表中的5个风险数据源文件；对应 `tests/position-risk/bitget-risk-source.test.ts`、`okx-risk-source.test.ts`、`ccxt-risk-source-factory.test.ts` 及合成 fixtures。

**输入/输出接口：** 后续任务使用本文件中的统一类型；来源字段继续白名单保留，不把原始响应直接暴露给页面。

```ts
type RiskExchangeId = 'bitget' | 'okx';
type RiskPart = 'settings' | 'positions' | 'pools' | 'adl';
type MetricState = 'VALID' | 'UNAVAILABLE' | 'NOT_APPLICABLE' | 'UNSUPPORTED' | 'INVALID';
interface ReadContext { generation: number; signal: AbortSignal; deadlineMonoMs: number }
interface RawRiskRead {
  exchangeId: RiskExchangeId; accountAlias: string; part: RiskPart;
  generation: number; startedAtMs: number; finishedAtMs: number; response: unknown;
  failure?: string;
}
interface PositionRiskSource {
  readonly exchangeId: RiskExchangeId; readonly accountAlias: string;
  read(part: RiskPart, context: ReadContext): Promise<RawRiskRead>;
}
interface RiskMetric {
  ruleId: string; state: MetricState; rawValue: string | null; sourceField: string;
  unit: 'ratio' | 'rank' | 'level'; observedAtMs: number; reason: string | null;
  requestStartedAtMs: number; requestFinishedAtMs: number; remoteUpdatedAtMs: number | null;
}
interface RiskSubject {
  key: string; scope: 'POOL' | 'POSITION'; exchangeId: RiskExchangeId; accountAlias: string;
  product: string; symbol: string | null; marginCoin: string; mode: string;
  side: 'long' | 'short' | null; quantity: string | null; quantityUnit: 'base' | 'contracts' | null;
  markPrice: string | null; liquidationPrice: string | null; metrics: readonly RiskMetric[];
}
interface RiskObservation {
  exchangeId: RiskExchangeId; accountAlias: string; generation: number;
  observedAtMs: number; accountMode: string | null; completePositions: boolean; subjects: readonly RiskSubject[];
  sourceStates: readonly {part: RiskPart; state: MetricState; lastSuccessAtMs: number | null; reason: string | null}[];
}
// normalizeRiskReads(reads: readonly RawRiskRead[]): RiskObservation
```

- [x] 写失败测试：实际 CCXT 类只注入 synthetic credentials 和 fake fetchImplementation，断言6个方法映射设计中的6条 GET；零隐含 loadMarkets、零 UTA、零真实请求。`BitgetRiskSource/OkxRiskSource.read` 的不支持 part 必须在任何调用前报告期望集合及实际值。
- [x] 构造真实形状的合成响应：Bitget `total>0/available=0`、双向相同币对、重复 ADL 键和缺 rank；OKX net 负 pos、acctLv2 USDT details、acctLv3/4根、逐仓字段。测试不借用生产解析器生成期望值。
- [x] 运行 `npm run build && node --test dist/tests/position-risk/bitget-risk-source.test.js dist/tests/position-risk/okx-risk-source.test.js dist/tests/position-risk/ccxt-risk-source-factory.test.js`；预期在签名空壳就绪后因业务断言失败，不因编译、访问环境/API失败。
- [x] 实现只读适配及严格归一化：有限十进制字符串、明确方向/数量单位、合法来源模式、完整数组/分页语义、独立指标有效性。OKX原始 `mgnRatio/adl` 保留原串；Bitget rank 仅支持[0,1]子域。未知/冲突字段不默认为0，部分失败不清别的指标。
- [x] **暂缓项边界测试：** crossedRiskRate 不触发本期阈值报警，其缺失不降低其他有效指标或产生 G1 故障通知；Bitget 全仓仍按标记价/预估强平价及 ADL 报警。页面明确未覆盖账户级保证金率；资产模式或持仓字段失败仍有覆盖警告。
- [x] 同命令通过，再提交本任务文件：`git commit -m "feat(risk): add CCXT position risk sources"`。记录本期已确认覆盖及暂缓项，不把原值展示当作全仓保证金率分类。

最低断言示例（fixtures 文件导出 `bitgetRawReads`，其默认值为完全合成的合法经典响应）：

```ts
const observation = normalizeRiskReads(bitgetRawReads({total: '2', available: '0', rank: '0.95'}));
assert.equal(observation.subjects.filter(x => x.scope === 'POSITION').length, 1);
assert.equal(observation.subjects.find(x => x.scope === 'POSITION')?.quantity, '2');
assert.equal(observation.subjects.find(x => x.scope === 'POSITION')?.quantityUnit, 'base');
```

## Task 2：精确规则、滞回与非敏感配置

**文件：** `risk-policy.ts`、`risk-evaluator.ts`、`position-risk-config.ts`；对应 `tests/position-risk/risk-evaluator.test.ts`、`tests/config/position-risk-config.test.ts`；必要时扩展 `src/errors/trade-ops-error.ts` 及其测试，复用证据/脱敏函数。

**接口：** Task 1 的 `RiskObservation` 输入；本任务定义后续仓储使用的状态与转换。

```ts
type RiskSeverity = 'WARNING' | 'CRITICAL';
interface RiskPolicy {
  version: string;
  rules: Readonly<Record<string, {warning: string; critical: string; downgrade: string; clear: string}>>;
}
interface AlertState {
  id: string; sourceKind: 'POSITION_RISK'; businessKey: string; ruleId: RiskRuleId | 'COVERAGE';
  subjectKey: string; subjectScope: 'POOL' | 'POSITION' | 'SOURCE'; exchangeId: RiskExchangeId; accountAlias: string;
  revision: number; active: boolean; severity: RiskSeverity; highestSeverity: RiskSeverity; firstSeenAtMs: number;
  lastObservedAtMs: number; recoveryCount: number; lastGeneration: number;
  recoveryTarget: 'DOWNGRADE' | 'CLEAR' | 'NO_ESTIMATED_LIQUIDATION' | 'POSITION_ABSENT' | null;
  endReason: 'THRESHOLD_CLEAR' | 'NO_ESTIMATED_LIQUIDATION' | 'POSITION_ABSENT' | null;
  evidence: Readonly<Record<string, unknown>>;
}
interface AlertTransition {
  businessKey: string; kind: 'OPEN' | 'UPDATE' | 'UPGRADE' | 'DOWNGRADE' | 'END';
  state: AlertState; endReason: 'THRESHOLD_CLEAR' | 'NO_ESTIMATED_LIQUIDATION' | 'POSITION_ABSENT' | null;
}
// evaluateRisk(previous: readonly AlertState[], observation: RiskObservation, policy: RiskPolicy): readonly AlertTransition[]
// readPositionRiskConfig(env: NodeJS.ProcessEnv, readText: (path: string) => string): {enabled: boolean; policy: RiskPolicy}
```

- [x] 先写参数化测试：spec §5所有阈值之前/相等/之后、负值/空值；严重优先；缓冲带不新开警告；降级/清除需2个不同且连续可信generation；失败/过期/重启清恢复计数；恢复依据改变重新计数，降级样本不冒充阈值清除样本；改变阈值不换报警业务键。
- [x] 测试多头100/90、空头90/100均为0.9；超过40位有效数字的临界值；盈利且保证金安全但 ADL 高；仓位缺席只接受连续两次完整持仓清单，跨模式/部分失败不误清；OKX空liqPx与Bitget官方非正liq价格语义不同。
- [x] 运行 `npm run build && node --test dist/tests/position-risk/risk-evaluator.test.js dist/tests/config/position-risk-config.test.js`，观察正确失败。
- [x] 实现纯判定：业务键含来源/账户/规则/对象维度，Decimal局部精度足够完成交叉乘法，不改全局配置；更新当前证据不每次价格变化追加生命周期事件。报警revision在影响通知内容的事实变化时更新，纯时间推进不更新。
- [x] 配置开关默认false；JSON阈值用十进制字符串、拒绝未知键/非法顺序/越界/本期未纳入的全仓保证金率配置。外部文件读取函数注入；无配置时用设计默认值。验证失败在启动监控前停止该模块，错误保留字段/期望/实际，既有订单恢复不受影响。
- [x] 复跑上述命令及 `node --test dist/tests/errors/*.test.js`；通过后提交 `feat(risk): evaluate risk with exact thresholds and hysteresis`。

两轮恢复的实际业务断言见 `tests/position-risk/risk-evaluator.test.ts` 的 `critical downgrade and full recovery require two distinct continuous trusted rounds`；使用合成原始读取和 `DEFAULT_RISK_POLICY`。此处 `AlertState` 只表示风险状态，HEDGE 使用共享 `HedgeAlert`，不建立平行类型。

## Task 3：观察、报警及投递意图原子持久化

**文件：** 映射中的风险仓储、共享仓储/schema及记录/端口文件；修改 `src/storage/schema.ts`、`src/storage/sqlite-strategy-repository.ts` 的迁移/校验；测试 `tests/storage/sqlite-position-risk-repository.test.ts`、`sqlite-hedge-monitoring-repository.test.ts`、`sqlite-repository.test.ts`。共享文件若已有实现则扩展，不另建替代仓储。

**接口：** 输入 Task 1/2 的观察、规则与纯转换；供调度/HTTP/发送器使用下面合同。所有读取DTO在 `monitoring-records.ts` 定义，字段来自spec §4/7/8，不包含 credentials 或任意原始响应。

```ts
type DeliveryState = 'PENDING' | 'SENDING' | 'DELIVERED' | 'UNKNOWN' | 'BLOCKED';
interface PageQuery { accountAlias?: string; active?: boolean; cursor?: string; notificationCursor?: string; limit: number }
interface Page<T> { items: readonly T[]; nextCursor: string | null }
interface ChannelView {
  state: 'NOT_CONFIGURED' | 'READY' | 'COOLING_DOWN' | 'BLOCKED' | 'STORAGE_UNAVAILABLE';
  pendingCount: number; retryUnknownCount: number; historicalUnknownCount: number;
  lastAcceptedAtMs: number | null; oldestPendingAtMs: number | null; nextAttemptAtMs: number | null;
}
interface RiskOverview {
  serverTimeMs: number; supportedScope: readonly string[]; policy: RiskPolicy; enabled: boolean;
  monitor?: Readonly<Record<string, unknown>>;
  accounts: readonly {accountAlias: string; sourceStates: RiskObservation['sourceStates']; stale: boolean}[];
  summary: {activeAlerts: number; criticalAlerts: number; coverageGaps: number};
  pools: Page<RiskSubject>; positions: Page<RiskSubject>; channel: ChannelView;
}
interface MonitoringEvent { id: number; kind: string; observedAtMs: number; evidence: Readonly<Record<string, unknown>> }
interface NotificationView {
  id: string; state: DeliveryState; supersededBy: string | null; attempts: number;
  firstQueuedAtMs: number; nextAttemptAtMs: number | null; lastEvidence: unknown;
}
interface AlertDetail {
  alert: AlertState; events: Page<MonitoringEvent>; notifications: Page<NotificationView>;
  eventUpperBound: number;
}
interface SourceAge {
  exchangeId: RiskExchangeId; accountAlias: string; part: RiskPart;
  ageMs: number | null; awaitingRefresh: boolean;
}
interface MonitoringRepository {
  applyObservation(observation: RiskObservation, policy: RiskPolicy, gap?: MonitoringGap): void;
  resetForProcess(): void;
  applyCoverageTick(nowMs: number, ages: readonly SourceAge[]): void;
  readOverview(query: PageQuery, nowMs: number): RiskOverview;
  readAlerts(query: PageQuery): Page<AlertState>;
  readAlert(id: string, query: PageQuery): AlertDetail | null;

}
```

三个读模型由本任务在 `monitoring-records.ts` 建立并严格验证；evidence也按事件种类白名单投影，不将任意JSON直接返回。`DingtalkAttemptResult`、`FrozenNotificationPayload` 及 `OutboxNotification` 的共享定义由本任务建立或复用，采用Task 5所列封闭合同；领取返回共享 `OutboxNotification`，带非空 attemptId 与 frozenPayload，按相同字段直接复用，不重复建类型；Task 5只导入使用，不能等到Task 5才让本任务编译通过。风险仓储的 `shared: SqliteHedgeMonitoringRepository` 委托唯一投递端口，不私有化队列：`claimDue(nowISO)` 返回带 frozenPayload 的 `OutboxNotification`；`coalesce(alertId, atAllOnCritical, force, monitoringTrusted)`、`recordAttemptResult(notificationId, attemptId, result, endedAtISO, random)`、`recoverSending(nowISO, random)` 共用该实现。`MonitoringGap` 保存故障起止、单调时间间隔和脱敏证据，在恢复观察事务中追加不可变缺口事件。clock注入共享仓储用于结果时间。领域规则ID和事件kind的允许集合必须按spec绑定并运行时校验，未知枚举报完整性错误。

- [x] 失败测试用内存/临时库：同业务键只有一个活动实例，同 `(alertId,kind,sequence)` 只有一个逻辑通知；任何一条写入被触发器拒绝时观察/事件/报警/outbox全部回滚，业务策略表和资金费率表完全不变。
- [x] 测试重启保留活动实例/首见时间，SENDING→UNKNOWN但不丢attempt；过期/部分观察不能恢复；重复generation不累计恢复次数；同时间分页稳定，全局计数不受页面筛选裁剪；损坏枚举/JSON不能聚合成健康。
- [x] 运行 `npm run build && node --test dist/tests/storage/sqlite-position-risk-repository.test.js dist/tests/storage/sqlite-hedge-monitoring-repository.test.js dist/tests/storage/sqlite-repository.test.js`，确认业务断言失败；沿用已批准对冲计划的严格 schema 版本迁移与对象校验，按执行时版本递增，不新增独立监控元数据体系或改变连接所有权。
- [x] 按spec §7新增风险 snapshots，复用/扩展 `hedge_alerts/hedge_notification_outbox/hedge_monitoring_events`；risk记录不伪造strategyId，HEDGE查询限定来源，共享发送器覆盖两类；attempt事件存 `hedge_monitoring_events` 并区分事件种类，读分页不加载全部历史。唯一活动报警与通知防重由数据库约束保障。迁移只支持明确识别的旧形状，未知/半安装schema不猜测修复。
- [x] `applyObservation` 在单个同步事务内取既有状态、纯计算、保存观察/变化/通知意图；读取与所有网络调用分离。首次发送前领取/冻结参数/attempt原子提交，提交异常零外部调用；结果按attempt追加，冲突保留证据不覆盖事实。
- [x] 复跑上述命令与 `node --test dist/tests/storage/*.test.js`，核对新增表与既有schema校验共存，然后提交 `feat(monitoring): persist risk alerts and notification intents atomically`。

事务故障测试要通过真实写路径注入，而非只手工设置状态：

```ts
database.exec("CREATE TRIGGER fail_outbox BEFORE INSERT ON hedge_notification_outbox BEGIN SELECT RAISE(ABORT, 'synthetic-outbox-write-failure'); END");
assert.throws(() => repository.applyObservation(criticalObservation, policy), /synthetic-outbox-write-failure/);
assert.equal((database.prepare('SELECT count(*) AS n FROM hedge_alerts').get() as {n: number}).n, 0);
assert.equal((database.prepare('SELECT count(*) AS n FROM position_risk_snapshots').get() as {n: number}).n, 0);
```

## Task 4：独立采集生命周期、整体截止与共享请求预算

**文件：** `position-risk-monitor.ts`、`ccxt-request-control.ts`；Task 1的factory；现有 `ccxt-exchange-gateway.ts::productionExchange`、资金费率factory只接入客户端请求控制；`tests/position-risk/position-risk-monitor.test.ts`、`tests/exchanges/ccxt-request-control.test.ts` 及既有factory测试。

**接口：** 消费source/repository/config；生产与fake共用时钟/取消接口，不从环境隐式取得依赖。

```ts
interface RiskClock { wallMs(): number; monoMs(): number; sleep(ms: number, signal: AbortSignal): Promise<void> }
interface RequestIdentity { exchangeId: 'bitget' | 'okx'; accountAlias: string | null; endpoint: string; owner: 'TRADING' | 'RISK' | 'FUNDING' }
interface RequestControl {
  acquire(request: RequestIdentity, signal: AbortSignal): Promise<() => void>;
}
// new PositionRiskMonitor({sources, repository, policy, clock}); requestControl 由 source factory 的 CCXT transport 注入
// start(): void; stop(): Promise<void>; runOnce(accountAlias: string): Promise<void>
```

sourceAges由监控器基于注入的单调时钟计算后传给Task3，重启/未启用/停用时awaitingRefresh为true，不能持久化旧单调时钟后跨进程相减，不能用墙钟回拨延长可信期。

- [x] 失败测试用可暂停fake：卡在预算等待、响应头、响应体、忽略abort四种位置；5秒到期零新出站、15秒轮次记不完整，未结束来源保留占位；其他来源/账户及独立30/120秒扫描继续。迟到旧generation不得刷新可信时间。
- [x] 验证共享控制：同UID、同限频endpoint的交易/监控合计符合已绑定上限；不同CCXT实例不能各自计满额度；风险额外每秒最多启动1次，交易恢复排队优先；资金费率是public/IP预算，不能误算成私有UID预算。429带更长Retry-After、无值60秒停源、鉴权受阻分别测试。
- [x] 运行 `npm run build && node --test dist/tests/position-risk/position-risk-monitor.test.js dist/tests/exchanges/ccxt-request-control.test.js`，确认实际失败点。
- [x] 实现控制在CCXT客户端装配层接入，保留CCXT签名、路径和返回处理；使用可注入 `fetchImplementation` 包装取消/完整响应体截止，不另写交易所协议。若需每调用上下文，使用Node内置AsyncLocalStorage，不用共享可变signal串扰并发请求。
- [x] 专门覆盖已读CCXT源码事实：`Exchange.fetch` 的定时器在 `handleRestResponse` 前清除，`fetch2` 先throttle后签名；因此整体deadline从预算前开始，排队取消后到达transport仍须拒绝发送，响应体必须在同一deadline内读完。不得只设置 `timeout=5000` 宣称合同成立；隐藏maxRetriesOnFailure固定0。
- [x] 集中登记现有endpoint预算键及官方上限，不改交易提交/对账业务逻辑。风险源停止时先停调度再取消、等真实在途终结；无法终结时保持受阻及所有权，不能超时换新发送/采集进程。
- [x] 请求起点登记与占用同一调度边界内完成，release只释放在途占位，不清除限频窗口中的已发生请求计数。模式不明时不将请求归到更宽预算；未纳管路径保留CCXT已有节流，报告覆盖边界，不声称全交易所限频都已统一证明。
- [x] 复跑上述检查与 `node --test dist/tests/exchanges/ccxt-gateway.test.js dist/tests/funding-rates/ccxt-funding-rate-source-factory.test.js dist/tests/strategy/order-monitor.test.js`；通过提交 `feat(risk): schedule bounded non-overlapping risk collection`。

## Task 5：可注入钉钉单次发送协议

**文件：** `dingtalk-client.ts`、`dingtalk-config.ts`；`tests/notifications/dingtalk-client.test.ts`、`tests/config/dingtalk-config.test.ts`；日志/错误脱敏及对应现有测试。

**接口：** 只执行一次投递；不在适配器内部重试，配置不进入通知参数或持久记录。

```ts
type DingtalkAttemptResult = {
  kind: 'ACCEPTED' | 'REJECTED' | 'UNKNOWN' | 'BLOCKED';
  evidence: unknown; // 脱敏 HTTP 状态、业务码、正文与完整原因链
  scope?: 'CHANNEL' | 'ITEM';
  certainty?: 'NOT_SENT' | 'REJECTED' | 'UNKNOWN';
  cooldownMs?: number; repairTag?: string;
};
interface FrozenNotificationPayload { title: string; text: string; atAll: boolean }
interface NotificationSender {
  send(payload: FrozenNotificationPayload): Promise<DingtalkAttemptResult>;
  waitForIdle?(): Promise<DingtalkAttemptResult | null>; // 逻辑截止后仍持有真实请求
}
// loadDingtalkConfig(env: NodeJS.ProcessEnv): DingtalkConfig
// DingtalkConfig: NOT_CONFIGURED/BLOCKED/READY 判别联合；READY 含 accessToken/secret/atAllOnCritical，仅供内存使用。
// new DingtalkClient({config, fetch, nowMs, secretProvider}); implements NotificationSender；内部凭证不得公开。
```

- [x] 失败测试完全fake fetch：独立用固定时间/合成secret计算HMAC，校验换行、毫秒、Base64及一次URL编码；禁止重定向；10秒涵盖响应体。测试HTTP200+业务错误、0/"0"、null/false/空串/非法errcode、5xx、429/410100、非JSON、未知码、HTTP/业务矛盾。
- [x] 配置两项均无→NOT_CONFIGURED，一项缺失/非法布尔→BLOCKED；这些情况fetch调用数为0。fake secret/sign/带凭证URL分别嵌进异常cause/message，日志/公开错误/入库证据不得泄漏，仍含本次HTTP状态、业务码、失败检查。
- [x] 运行 `npm run build && node --test dist/tests/notifications/dingtalk-client.test.js dist/tests/config/dingtalk-config.test.js`，确认失败，再按spec §8及共享设计9.4的逐行分类实现；HTTP2xx与合法零码必须同时成立。
- [x] 扩展现有敏感值保护入口，拒绝任意发送host；正文为固定字段Markdown摘要，纯文本转义，不复制任意原始异常。默认不@全员，已恢复摘要即使历史严重也不@全员。
- [x] 复跑上述命令及 `node --test dist/tests/logging/*.test.js dist/tests/http/public-error.test.js dist/tests/errors/*.test.js`；提交 `feat(notifications): add signed single-attempt DingTalk transport`。

## Task 6：C 退避、当前摘要及未知结果恢复

**文件：** `notification-policy.ts`、`notification-dispatcher.ts`、`notification-summary.ts`；Task3的仓储领取/结果接口；`tests/notifications/notification-dispatcher.test.ts`、`notification-summary.test.ts`、`tests/monitoring/notification-recovery.test.ts`。

**接口：** `new NotificationDispatcher({store, sender, nowMs, monotonicMs, random})`（store使用Task3的共享投递端口），`start():void`、`stop():Promise<void>`、`runOnce():Promise<void>`。`random:()=>number` 注入0—1值；摘要读取同一仓储事务中的报警revision/事件/待发关系，不能在HTTPGET内调用派发。

- [x] 先写fake clock/sender与临时库的红测试：所有退避级数、超过24小时继续、0/20%抖动、6.1秒间隔、10分钟及更长Retry-After；永久错误修复前零重试，NOT_CONFIGURED不能当成功。重启/新摘要/升级/恢复不清失败级数或提前到期。
- [x] 按真实路径触发成功响应后落库失败、发送前提交异常、响应丢失、重启SENDING、底层请求未结束、迟到/不匹配结果；成功证据仍在内存只存结果不重发，已接收状态不回退，读不到尝试记录不派发。
- [x] 红测试构造10:00首次、10:05升级、10:10恢复、14:00通道恢复；到期仅派发当前恢复摘要，包含原始时间/最高级别/恢复证据。原UNKNOWN仍是未知；未发送旧项是被替代；当前摘要成功不改旧原项DELIVERED。
- [x] 运行 `npm run build && node --test dist/tests/notifications/notification-dispatcher.test.js dist/tests/notifications/notification-summary.test.js dist/tests/monitoring/notification-recovery.test.js`，确认失败。
- [x] 实现按due选择后再核对revision；摘要以 `(alertId, revision, coveredThroughEventId)` 持久防重，独立通知ID和supersededBy，冻结原参数不改；SENDING或已持成功待保存时不能抢占。只在派发边界合并，不每10秒堆摘要；无事实变化沿原有效通知重试。
- [x] 实现跨报警调度：到期首次/升级/结束/摘要优先于提醒；同类严重优先，同级按原积压年龄；某项UNKNOWN/BLOCKED可被当前摘要替代但不并发发两项；通道级故障仍挡住全体。当前覆盖失效的摘要写“最后已知，当前无法核实”。
- [x] 同命令通过后提交 `feat(notifications): retry and summarize current alert state durably`；记录C可能重复的限制，不把一次成功fake当成真实钉钉可达验证。

独立计时断言，`retryDelayMs(failureCount: number, random: () => number)` 由 `notification-policy.ts` 导出纯策略函数供控制逻辑使用：

```ts
assert.deepEqual([1,2,3,4,5,6,7,8].map(n => retryDelayMs(n, () => 0)),
  [10000,30000,60000,120000,300000,900000,1800000,1800000]);
assert.equal(retryDelayMs(1000, () => 0), 1800000); // 长期故障，不自动截止
```

## Task 7：只读页面、服务装配与故障隔离

**文件：** `position-risk-routes.ts`、3个 `public/position-risk.*`、`index.html`、`main.ts`、`server.ts`、`.env.example`、`docs/usage/operator-guide.md`、按引用需要同步 `README.md`；`tests/http/position-risk.test.ts`、`position-risk-ui.test.ts`、`tests/main.test.ts`、`tests/support/runtime-status-fixture.ts`。

**接口：** `registerPositionRiskRoutes(app, repository, clock)`；`BuildServerDependencies` 新增可选 `monitoringRepository`；`ComposeServiceOptions` 增加 riskSourceFactory、monitoringRepositoryFactory、positionRiskMonitorFactory、notificationDispatcherFactory、sender/clock/random 注入；生产默认使用同一DB/共享requestControl/唯一发送器。所有fixture显式fake这些新依赖。

- [x] 红测试通过Fastify inject请求3类GET：200列表/详情、404无实例、400坏游标/limit、503存储不可用/明确完整性错误；零fake exchange/send调用，策略/订单表无写，摘要覆盖全部配置对象。limit默认50最大100，cursor绑定过滤条件与稳定排序，事件页固定上界。
- [x] 沿用 `tests/http/status-ui.test.ts` 的node:vm假DOM方式写页面测试：全仓池与仓位分列、带单位、last-known/stale覆盖、NOT_CONFIGURED与已接收不同、纯textContent、5秒/隐藏暂停/重新可见立即刷新、旧请求不覆盖新筛选；无需新增浏览器框架。
- [x] 运行 `npm run build && node --test dist/tests/http/position-risk.test.js dist/tests/http/position-risk-ui.test.js`，确认失败，再实现白名单DTO与纯本地投影；不要将原始响应/凭证返回给页面。
- [x] 在 `composeService/startService/shutdown` 接入生命周期：独占连接取得后建monitoring仓储；开关false不创建可出站risk source；启用且配置有效才调度。风险/通知配置受阻只使该模块受阻，不停止既有OrderMonitor恢复；持久化失败显示降级并停通知领取，不绕过outbox。
- [x] 停机顺序：停新领取/采集，取消并等待真实在途，确认监控/通知不再访问存储后关闭原连接；无法结束不得释放所有权启动替代worker。启动旧快照标待刷新，直到当前模式及覆盖重新确认。
- [x] 同步占位配置、默认阈值文件格式/示例、支持范围、G1后续事项及全仓保证金率未覆盖提示、C重复风险/摘要、查看错误和部署启用步骤；README如引用监控页需加链接，不写成已经证明生产权限。HTTP错误继续包含脱敏method/path/query/body。
- [x] 复跑本任务测试及 `node --test dist/tests/main.test.js dist/tests/http/*.test.js`；通过提交 `feat(risk): expose local monitoring page and service lifecycle`。

## Task 8：整体回归、范围边界及交付审查

**文件：** `tests/acceptance/position-risk-monitoring.test.ts`；本任务相关spec、操作说明、实施验证报告 `docs/superpowers/reports/2026-10-17-position-risk-monitoring-implementation-review.md`。

- [x] 用fake来源＋fake钉钉＋临时库贯通“采集→保证金/强平/ADL命中→页面→投递→升级→断网/重启→恢复摘要”；同时运行原对冲fake流程，断言监控未增加submit/cancel/account-mode调用，不改变完全对账与一次GTC结果。
- [x] 验证全部对象无持仓、部分失败、同UID并发预算、长期停机/时钟回拨、数据库不可用/容量失败、旧worker未结束、页面连续刷新；每个错误保留实际失败证据且不含synthetic secrets。不能只直接改状态然后声称覆盖了崩溃窗口。
- [x] 先审计所有新增factory、process-test与fixture在出站前已替换生产依赖；运行 `npm test`，要求退出0、失败0；`npm run build`已包含在该命令中不重复无理由重跑。任何失败按systematic-debugging定位，修复后重跑受影响检查及必要回归。
- [x] **本期范围验收：** Bitget 全仓价格接近度/ADL、Bitget 逐仓及 OKX 三类风险、页面和钉钉均有对应测试；crossedRiskRate 分类未启用且页面准确标注范围。G1 保留为后续事项，不是本期未完成任务；不得宣称账户级保证金率已被价格规则等价覆盖。
- [x] 逐项对照spec §10和上文Task，记录命令、退出码、关键输出、文件与符号。全部实现完成后按项目规则做whole-branch审查及consistency-check；完成结论必须按最新确认范围陈述，不把后置的全仓保证金率功能包含在已交付能力中。
- [x] 检查配置模板/操作说明/共享物理命名与实际代码一致；共同通知只存在一个发送器。确认无真实凭证/数据库/网络操作后，提交本任务剩余改动 `test(risk): verify monitoring recovery and trading isolation`，按获准方式交付；不擅自推送/部署。

## 计划自检与执行交接

需求映射：spec §2/4→Task1；§5/9配置→Task2；§7持久化→Task3；§6→Task4；§8协议→Task5、C/摘要→Task6；§7页面与生命周期→Task7；§10全矩阵→Task8。G1 是未来启用 Bitget 全仓保证金率的证据门槛，已按用户决定移出本期任务；Task1/8验证暂缓项不会误报为已覆盖，不能把范围调整称作 G1 已解决。

本计划只落实当前设计，不含生产调用、部署或完整实现代码。执行时采用独立工作树，并按 `executing-plans` 在本会话逐任务执行即可；如用户指定代理方案，再加载对应执行技能。执行批准已记录于相邻 spec 决策记录；按本计划逐任务实施及验证，不扩展后置的 Bitget 全仓保证金率分类。

## 实施交接说明

2026-10-17 独立分支阶段复用共享基础并扩展风险监控。2026-10-18 用户授权合并 main 及去重后，保留 main 已完成的交易 observer、对冲监控页面和串行循环；共享 schema 统一为6，支持已知4及两种严格5形状迁移。整个进程只有一个 outbox、一个 `NotificationDispatcher` 和 `DingtalkClient`，默认风险采集仍关闭。当前整合与验证见[集成报告](../reports/2026-10-18-position-risk-main-integration.md)。

实现中的通知结果类型沿用已有共享合同：HTTP/业务证据放 `evidence`，限流用 `cooldownMs`，单项故障名为 `ITEM`；不建立第二套平行 DTO。只读详情通知有独立 `notificationCursor`，模块与通道的配置/存储故障通过 overview 的 `monitor` 证据展示。生产请求预算在 CCXT source factory 的 transport 层共享，monitor 不持有无效的 requestControl 参数。上述均为已批准职责的接口对齐，范围与默认策略不变。

## 2026-10-18 合并 main 与去重补充

用户已明确授权本地合并并处理重复功能；沿用已批准的共享合同，不新增交易行为。

- [x] 将审查的模式冲突恢复、按指标通知可信度、来源真实完成时间转为失败回归并修复；扩展覆盖停用/重启旧报警不可冒充当前可信。
- [x] 保留 main 对冲 observer、页面、完全对账和串行循环，只装配一个共享仓储实例、发送器和生命周期；按来源隔离业务扫描与提醒。
- [x] 统一 schema6，严格识别 main-v5 和 risk-v5；验证未知/损坏拒绝、迁移回滚、旧正文与不可变事件保留。
- [x] 合并重复配置、首页导航、通知正文入口及统计逻辑；同步使用说明及当前设计，保留历史阶段报告。
- [x] 完成最终验证及本地合并；记录命令、退出状态、关键输出和合并提交。main 合并提交为 `d6c0dba`，合并后 `npm test` 退出0（2422通过、0失败、0跳过），详见[集成报告](../reports/2026-10-18-position-risk-main-integration.md)。

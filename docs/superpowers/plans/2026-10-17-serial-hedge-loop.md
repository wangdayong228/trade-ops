# 串行循环对冲实施计划

## 适用性补充（2026-10-19）

本计划保留历史实施记录。[已批准的同交易所对冲设计](../specs/2026-10-18-same-exchange-hedging-design.md) 及[实施计划](2026-10-19-same-exchange-hedging.md) 替代本文复用旧预检时的不同所限制及其独立资金账户假设。两家同所组合适用于全部执行模式；OKX 同所共享资金检查、Bitget 经典合约余额来源检查贯穿确认与每轮预检。原串行推进、完全对账、父子关系和恢复边界继续适用。

> **执行代理须知：** REQUIRED SUB-SKILL：使用 `executing-plans` 在当前会话逐项实施；用户选择子代理执行时使用 `subagent-driven-development`。所有步骤用复选框跟踪。用户于 2026-10-17 明确授权在 worktree 实施；按执行技能逐项实现并审查。

**目标：** 一次确认总量与每轮目标后，串行复用单次对冲，按实际配平量推进，支持安全恢复和基础进度展示。

**架构：** 同进程循环服务管理父任务及轮次关联，既有协调器负责每轮交易和对账。两张新表与原策略表共用唯一 SQLite 连接，父子创建、认领和失效由同一仓储原子提交。沿用监控器调度，不增加队列、外部服务或交易所协议。

**技术栈：** Node >=20、TypeScript、CCXT 4.5.68、better-sqlite3 12.x、decimal.js 10.x、Fastify 5.x、Pino、原生前端、node:test；保持锁文件与既有依赖。

**依据：** [已批准规格](../specs/2026-10-17-serial-hedge-loop-design.md)、[决策记录](../specs/2026-10-17-serial-hedge-loop-design-decision-trace.md)、[编码规范](../../standards/code-rules.md)。计划编写时的绑定代码为 `7db4615` 及其业务前序 `e669bef`，当时业务 schema 为 v3；规范第 5、6 条采用用户当前工作区修订。实际实施从 `8650599` 开始，验收证据见[实施报告](../reports/2026-10-17-serial-hedge-loop-verification.md)。

## 合并整合补充（2026-10-17）

用户现已授权合并到 main。功能分支 `b53e600` 的七个 Task 已完成；目标 main `4fa7ef9` 包含监控与通知。整合以 v5 同时容纳两者，保留已落地监控；原功能分支独立交付的 v4 及 2173 项测试是历史阶段。整合增加两种合法 v4 来源迁移、损坏拒绝、回滚和重开验证；保留确认观测，关停门禁置于首次 await 之前。最终证据见[合并验收报告](../reports/2026-10-17-serial-hedge-loop-main-integration.md)。

## 全局约束

- 完全对账是子任务进入终态和授权 GTC 的必要条件；只统计本次订单实际基础币成交，数量不得经过 JS Number。
- 只在当前轮可靠 HEDGED 后创建下一轮；目标 `min(每轮上限, 剩余量)`，实际超量如实展示，不可交易尾差停止且不算完成。
- 已提交结果未知时查询原 ID，不重发、不创建替代轮次；不新增提交重试、撤单、自动平仓或账户设置修改。
- 父任务终态不可逆，未决子任务阻止父任务终态化；父任务的阻塞不能使已有子任务失去原监控。
- 每次状态或授权变更先检查后执行；持锁时条件异常变化属于完整性错误，不能当作正常竞争忽略。
- 加载并遵循 `durable-async-task-lifecycle`、`fail-fast-with-evidence`；HTTP 本期无通用幂等键，未来引入时必须遵循 `request-idempotency`，本期不冒充原响应重放。
- 测试仅用 fake gateway、合成环境、临时/内存 SQLite、HTTP inject；绝不读取真实凭证、真实 `.env` 或业务库，不访问任何真实 exchange API。
- 单进程、单库独占；同一连接执行迁移和组合事务。读取 API 不访问交易所、不驱动交易。
- 沿用后台 5 秒调度；页面 5 秒只读刷新。关闭页面不撤销授权，关停门禁在异步预检返回后认领前再次检查。
- 保留目标 main 已批准落地的对冲监控/钉钉方案；循环不新增其专属模型，不增加全任务列表、批次分页、暂停/继续按钮或跨循环账户占位。
- 本计划给出接口、步骤、失败证据和验收，不预写生产实现。每个代码任务先建立可解释的失败测试，再写最小实现，不通过削弱断言消除失败。

## 文件边界与依赖

| 文件 | 责任与任务 |
| --- | --- |
| 新增 `src/domain/hedge-loop.ts` | 循环输入、状态、精确累计与剩余量；Task 1 |
| 新增 `src/strategy/hedge-loop-evidence.ts` | 从可靠 HEDGED 子任务的本地事实取得唯一配平量；Task 1 |
| 修改 `src/errors/trade-ops-error.ts` | 循环错误码和对象合同；Task 1 |
| 新增 `src/storage/hedge-loop-repository.ts` | 父任务、轮次快照与仓储接口；Task 2 |
| 新增 `src/storage/hedge-loop-schema.ts`、`sqlite-hedge-loop-store.ts` | 新表 DDL、严格结构验证及本地行读写；Task 2 |
| 修改 `src/storage/schema.ts`、`sqlite-strategy-repository.ts`、`strategy-repository.ts` | v5 整链迁移、唯一连接组合事务、单次认领隔离；Task 2 |
| 新增 `src/strategy/confirmation-validation.ts` | 提取既有预检输入转换、复检与漂移比较供两类任务共享；Task 3 |
| 修改 `src/strategy/confirmation-service.ts` | 独立确认入口拒绝循环子任务；Task 3 |
| 新增 `src/strategy/hedge-loop-service.ts` | 创建、确认、推进、阻塞和关停；Task 3/4 |
| 修改 `src/strategy/order-monitor.ts` | 追加父任务扫描，保留子任务恢复；Task 4 |
| 修改 `src/main.ts` | 组合同一个循环服务，接入 HTTP、监控和关停；Task 5 |
| 新增 `src/http/hedge-loop-routes.ts`；修改 `src/http/server.ts` | 循环路由；通过现有 server 的安全投影/日志/后台任务边界接线；Task 5 |
| 新增 `public/hedge-loops.js`；修改 `public/index.html`、`app.js`、`styles.css` | 同一页面的循环控制与展示；Task 6 |
| 新增 `tests/support/hedge-loop-fixture.ts` | fake 网关、临时库、可控异步关口与外部订单账本；Task 3/4/7 按需要扩展 |
| `tests/domain/hedge-loop.test.ts`、`tests/strategy/hedge-loop-evidence.test.ts` | 数量与完成证据；Task 1 |
| `tests/storage/sqlite-hedge-loop-repository.test.ts` | 数据、迁移、组合事务与故障；Task 2 |
| `tests/strategy/hedge-loop-service.test.ts`、`tests/http/hedge-loop-routes.test.ts`、`tests/http/hedge-loop-ui.test.ts` | 确认/推进、接口、页面；Task 3—6 |
| `tests/acceptance/hedge-loop.test.ts`、`docs/usage/operator-guide.md`、`README.md`、`docs/manual/feature_list.md` | 跨模块故障验收及用户说明；Task 7 |

依赖顺序：1 → 2 → 3 → 4 → 5 → 6 → 7。上述是本功能的局部边界；不整体重构现有 3330 行仓储、1563 行 server 或 2056 行 app.js。新 store 是同连接内的存储细节，组合事务和 poisoning 所有权始终留在 `SqliteStrategyRepository`。

## 共同接口与数据合同

以下代码块只定义跨任务接口，类型按所列文件导入，不是生产实现。

Task 1 在 `src/domain/hedge-loop.ts` 提供：

```ts
type HedgeLoopState = 'PENDING_CONFIRMATION' | 'RUNNING' | 'COMPLETED' | 'STOPPED';
interface HedgeLoopInput extends Omit<PreflightInput, 'requestedBaseQuantity'> {
  readonly totalBaseQuantity: string;
  readonly batchBaseQuantity: string;
}
interface HedgeLoopProgress {
  readonly completedBaseQuantity: string;
  readonly remainingBaseQuantity: string;
  readonly excessBaseQuantity: string;
  readonly completedBatches: number;
  readonly nextRequestedBaseQuantity: string | null;
}
function validateHedgeLoopInput(input: unknown): HedgeLoopInput;
function calculateLoopProgress(total: string, batch: string,
  completed: readonly string[]): HedgeLoopProgress;
```

`nextRequestedBaseQuantity` 仅是数量候选，仍须通过前序完整性、父状态和当轮预检；数量已满足时为 null。`hedge-loop-evidence.ts` 提供 `hedgedBaseQuantity(strategy: Readonly<StrategyRecord>, orders: readonly StrategyOrderRecord[]): string`，仅接受已验证 HEDGED 的正成交量，失败抛具备字段证据的存储完整性错误。

Task 2 在 `src/storage/hedge-loop-repository.ts` 提供：

```ts
interface HedgeLoopRecord {
  readonly id: string;
  readonly state: HedgeLoopState;
  readonly input: HedgeLoopInput;
  readonly initialPreflight: PreflightResult;
  readonly confirmedAt: string | null;
  readonly issue: ErrorDetail | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}
interface HedgeLoopBatch {
  readonly loopId: string;
  readonly batchNumber: number;
  readonly strategy: StrategyRecord;
  readonly orders: readonly StrategyOrderRecord[];
}
interface HedgeLoopSnapshot {
  readonly loop: HedgeLoopRecord;
  readonly batches: readonly HedgeLoopBatch[];
}
interface HedgeLoopRepository {
  createLoop(input: HedgeLoopInput, preview: PreflightResult): HedgeLoopSnapshot;
  getLoop(id: string): HedgeLoopSnapshot;
  listRunningLoopIds(): readonly string[];
  getLoopIdForStrategy(strategyId: string): string | null;
  appendLoopBatch(expected: HedgeLoopSnapshot, preview: PreflightResult): HedgeLoopSnapshot;
  commitLoopConfirmation(expected: HedgeLoopSnapshot): void;
  invalidateLoopBatch(expected: HedgeLoopSnapshot, failure: ErrorDetail): void;
  stopLoop(expected: HedgeLoopSnapshot, failure: ErrorDetail): void;
  completeLoop(expected: HedgeLoopSnapshot): void;
  recordLoopBlock(expected: HedgeLoopSnapshot, failure: ErrorDetail | null): void;
}
```

`SqliteStrategyRepository` 同时实现两个仓储接口；`StrategyRepository` 增加相同的 `getLoopIdForStrategy`。`getLoop` 在一个本地一致读事务中取得所有关联事实；不把它用于展示全部历史列表。`expected` 不是可信的授权对象：每个写事务独立重读父版本、全部关联、子身份/状态/订单和数量，比较原始持久字段并验证规则。不得重新序列化归一化 JSON 代替保存字节作 CAS。

`issue` 为循环自身已脱敏的错误；STOPPED 必须有失败证据，COMPLETED 必须无阻塞；RUNNING 的 issue 只诊断，不授权下单。`recordLoopBlock` 仅操作 RUNNING，重复同一阻塞不反复改版本；只有原失败条件已被本轮可靠检查证明通过时才传 null 清除，不能凭 HTTP 请求成功清除。父子终态事务清楚区分最新子任务未提交、可靠失败与尚未核清三种情况。终态矛盾经原有安全错误输出/日志保留，不修改终态或向 COMPLETED 写阻塞 issue，不新增终态查所。

Task 3/4 在 `src/strategy/hedge-loop-service.ts` 提供：

```ts
interface HedgeLoopServiceDependencies {
  readonly repository: HedgeLoopRepository;
  readonly preflight: Pick<PreflightService, 'run'>;
  readonly coordinator: Pick<HedgeCoordinator, 'confirmAndExecute'>;
  readonly secretProvider?: () => readonly string[];
  readonly operationalLog?: OperationalLog;
  readonly observer?: HedgeObserver;
}
class HedgeLoopService {
  constructor(dependencies: HedgeLoopServiceDependencies);
  create(input: unknown): Promise<HedgeLoopSnapshot>;
  confirm(id: string): Promise<void>;
  advance(id: string): Promise<void>;
  recover(): Promise<void>;
  beginShutdown(): void;
  stop(): Promise<void>;
}
```

`confirm` 只提交授权，不持锁调用协调器；HTTP 受理后将 `advance(id)` 纳入原后台任务集合。`recover` 扫描 RUNNING，每个循环一次最多认领一轮；`beginShutdown` 同步关闭新认领，`stop` 等待所有已开始的 create/confirm/advance 调用退出。所有状态查询通过仓储快照和纯数量函数完成。

## Task 1：数量、终态证据与诊断合同

**文件：** 新增上述 domain/evidence 模块及两份测试；修改 `src/errors/trade-ops-error.ts`、`tests/errors/trade-ops-error.test.ts`、`tests/errors/error-evidence.test.ts`。读取 `hedge-reconciliation-evidence.ts::inspectLocalTopology`、`hedge-reconciliation.ts::reconciledAmounts/isFullyHedgedGtc`，不替换其决策入口。

**消费/产出：** 消费现有 `PreflightInput`、`StrategyRecord`、`StrategyOrderRecord`；产出共同接口中的输入/进度类型、校验和 `hedgedBaseQuantity`。

- [x] 写数量失败测试：10/1 的 C=0、9、10、10.005；2.5/1；B>T；输入或completed含零、负值、指数、空值、非数值时拒绝（空completed列表合法），未知字段拒绝；0.8+九次1=9.8，下一轮0.2；总量和累计超过40位仍精确。
- [x] 写证据失败测试：三种执行模式、contractSize 非1、报价币预算与基础币实际成交不同、合法完全成交 canceled GTC；拒绝双零、未终态、错角色、GTC非完整成交、两腿不等及 HEDGED 声明与记录矛盾。通过原仓储合法写入的案例与仅为损坏测试直接构造的案例明确区分。
- [x] 执行 `npm run build && node --test dist/tests/domain/hedge-loop.test.js dist/tests/strategy/hedge-loop-evidence.test.js`；先确认因新增合同缺失或行为断言失败而红，不能接受测试自身语法错误。
- [x] 实现动态精度的十进制求和/相减/比较及输入校验；支持范围沿用现有输入与精确运算上限。证据校验复用 `inspectLocalTopology` 和仓储已验证快照，按现有可靠市价终态、GTC残差守恒、正成交相等条件核实，不访问交易所，不写状态。
- [x] 错误合同增加 `HEDGE_LOOP_NOT_FOUND`、`HEDGE_LOOP_STATE_MISMATCH`、`HEDGE_LOOP_OPERATION_BUSY`、`HEDGE_LOOP_CHILD_FAILED`、`HEDGE_LOOP_SHUTTING_DOWN`、`STRATEGY_LOOP_CONFIRMATION_REQUIRED`；新增 `type: 'hedge-loop'` 对象，含 loopId、可选 strategyId/field，轮号放安全 evidence。同步严格解析、中文描述、投影与敏感信息测试；精度/记录损坏继续用具体数量或存储错误码。
- [x] 复跑本任务命令及 `node --test dist/tests/errors/*.test.js dist/tests/strategy/hedge-reconciliation.test.js`，预期全部通过；核对手算量与现有单轮对账结论一致。
- [x] 提交本任务文件：`git commit -m "feat(hedge): define loop quantities and completion evidence"`。

## Task 2：两表存储、原子事务和 schema 迁移

**文件：** 新增共同文件表中的三个循环存储文件及存储测试；修改三个既有存储文件、`tests/storage/sqlite-repository.test.ts`、`tests/strategy/confirmation-service.test.ts` 中 ControlledRepository 和必要的 StrategyRepository doubles。

**消费/产出：** 消费 Task 1 的数量及证据函数；产出 `HedgeLoopRepository`，既有仓储增加循环归属查询和禁止独立认领的守卫。

- [x] 写存储失败测试：父/首轮/关联同时创建； `(loop_id,batch_no)` 与 strategy_id 唯一；跳号、非最新未完成轮、父参数漂移、伪造 expected、子记录或订单变化被拒绝；无完整前序证据不能 append/complete。
- [x] 写故障注入测试：在父写入、子写入、关联写入、确认提交、失效提交和回滚核验处失败；只有完全成功或完全回滚。回滚/回读也失败时同一个仓储实例停止父与子读写及恢复。确认时钟回拨拒绝，普通执行更新时间沿用单调保护。
- [x] 写迁移失败测试：空库、合法 v1/v2/v3 及两种合法 v4 到 v5；保留策略、原始 request/snapshot JSON、订单事件及资金费率数据；新表/索引缺损、未知版本拒绝；升级链最后阶段失败仍回到原版本，不能留下部分升级的 v3。
- [x] 执行 `npm run build && node --test dist/tests/storage/sqlite-hedge-loop-repository.test.js dist/tests/storage/sqlite-repository.test.js`，记录预期失败。
- [x] 实现 v5 元数据与两表 DDL、foreign key、唯一键及严格结构验证；将 v5 纳入现有整链事务和 schema 分类，不在仓储外另开连接，也不吞掉同名坏表。若执行时已有别的已批准迁移，先同步计划中的版本和冲突，不能覆盖它。
- [x] 实现所有接口事务：create/append 校验实际 Q/E 和基线；commit 同时确认父/当前子；invalidate 同时停止父和无订单子；stop/complete 核实全体子任务条件。共用原确认内核，不外套调用公开 `confirmPreflight`；组合回滚验证覆盖父、子、关联和事务状态。
- [x] 通用 `claimForExecution`、独立 `confirmPreflight` 和可到达的独立待确认迁移入口均拒绝循环子任务，循环组合入口仅在父授权和本轮检查成立时认领。对子任务合法 EXECUTING/WAITING_HEDGE 的查询、落库及恢复保持可用。
- [x] 重跑本任务命令及 `node --test dist/tests/storage/sqlite-process-owner.test.js dist/tests/strategy/confirmation-service.test.js`，预期通过；提交 `feat(storage): persist hedge loop ownership and atomic transitions`。

## Task 3：共享复检与一次授权

**文件：** 新增 `confirmation-validation.ts`、`hedge-loop-service.ts`、`tests/strategy/hedge-loop-service.test.ts`、`tests/support/hedge-loop-fixture.ts`；修改 `confirmation-service.ts` 及既有确认测试。

**消费/产出：** 消费 Task 2 原子仓储；先提供 `create/confirm` 和生命周期门禁，推进方法在 Task 4 完成。共享模块提供以下明确接口，沿用现有首错和错误投影语义：

```ts
function preflightInputForStrategy(record: Readonly<StrategyRecord>): PreflightInput;
function findPreflightDrift(strategyId: string, expected: Readonly<PreflightResult>,
  actual: Readonly<PreflightResult>, options: { compareEffectiveQuantity: boolean }): TradeOpsError | undefined;
function revalidatePendingStrategy(record: Readonly<StrategyRecord>,
  preflight: Pick<PreflightService, 'run'>): Promise<TradeOpsError | undefined>;
```

- [x] 写首次创建/确认失败测试：预检首错后无后续调用/无记录；确认期间无订单；市场、账户、有效量漂移原子失效；最新价格/余额合法变化通过；锁忙不复检、不失效；不确定提交不能返回受理。
- [x] 写入口隔离测试：用独立确认服务确认循环子任务，必须在交易所读取前拒绝；直接协调器走 pending 认领也不得出单；独立单次任务仍按原合同运行。
- [x] 写重复确认测试：同 loopId RUNNING 重试返回既有受理、不重新复检；COMPLETED/STOPPED 返回状态冲突，GET 仍能核实原结果；错误请求体不因资源已确认而放过。此处不引入幂等键或原响应保存表。
- [x] 执行 `npm run build && node --test dist/tests/strategy/hedge-loop-service.test.js dist/tests/strategy/confirmation-service.test.js`，确认失败原因，再提取共享复检函数；既有确认错误信息、先后顺序、事务保护不能改变。
- [x] 实现循环 create/confirm：父 ID 锁覆盖检查和异步复检，必要时按父后子取锁；父确认基线 immutable；所有退出释放锁；只有事务提交且子锁释放后才可让后续 advance 调用协调器。持久化前使用 secretProvider 做现有安全错误投影。
- [x] 复跑本任务测试，预期通过；提交 `feat(hedge): authorize loops through shared confirmation checks`。

## Task 4：串行推进、恢复与关停门禁

**文件：** 完成 `hedge-loop-service.ts`；修改 `order-monitor.ts`、`tests/strategy/order-monitor.test.ts`，扩展 service 测试及 fake fixture。

**消费/产出：** 提供完整 `HedgeLoopService`。`OrderMonitor` 在既有前三个构造参数后增加可选第四项 `Pick<HedgeLoopService, 'recover'>`，第五项沿用 main 的可选 HedgeObserver，main 的监控调用方同步移至第五项；原前三参数调用仍有效。运行后每轮先执行原子任务扫描，再调用循环扫描，一条循环失败不能跳过其他循环或下次扫描。

- [x] 写调度失败测试：WAITING_HEDGE、unknown、暂时查不到和账户守卫受阻均不建立下一轮；当前轮 HEDGED 后才能按实际量继续；每次调度最多启动一个新轮；两次 advance 与监控重叠仅建立一次。
- [x] 写基线与尾差测试：剩余量可变但市场/账户固定；余额不足或规则漂移停止；尾差最小量/金额不足不放大数量；本轮均价来源和 GTC 完全沿用既有协调器。
- [x] 写恢复测试：复用已关联 pending 子任务完成复检；EXECUTING 无订单由原协调器恢复；planned/提交结果未知只查原 client ID；已 HEDGED 的子任务能从父扫描衔接；STOPPED/COMPLETED 永不重开。
- [x] 写关停竞争测试：用可控 promise 卡住预检，调用 beginShutdown，再释放 promise，断言新认领/订单为零；stop 等待在途推进退出。未决子任务不能让父任务 STOPPED，监控即使父诊断受阻仍查原子任务；迟到矛盾证据不改变终态。
- [x] 执行 `npm run build && node --test dist/tests/strategy/hedge-loop-service.test.js dist/tests/strategy/order-monitor.test.js`，确认失败，再实现 advance/recover：优先处理既有当前轮，HEDGED 后汇总，创建与关联一个下一轮，双重预检和原子认领，不递归追下一轮。
- [x] 实现 beginShutdown 同步门禁，在所有 await 后涉及新创建/认领的地方检查；stop 等待本服务在途调用。循环数据故障不新增发送；仓储仍可用时已合法认领子任务继续原恢复；若共享仓储已 poisoning，沿用整仓拒绝直到重启验证，不能另开连接绕过。重复阻塞不导致持久版本无限增长。
- [x] 复跑本任务命令及 `node --test dist/tests/strategy/hedge-coordinator.test.js dist/tests/strategy/hedge-reconciliation.test.js`；提交 `feat(hedge): advance and recover serial hedge loops`。

## Task 5：HTTP、只读投影与服务接线

**文件：** 新增循环 routes 和 HTTP 测试；修改 `server.ts`、`main.ts`、`tests/http/server.test.ts`、`tests/main.test.ts`，按需使用既有 runtime fixture。

**消费/产出：** `BuildServerDependencies` 增加可选 `hedgeLoops: { service: HedgeLoopService; repository: HedgeLoopRepository }`；真实 composeService 始终注入，旧测试依赖可不注入而不注册新路由。`ServiceComposition` 暴露同一 `hedgeLoopService`，`RunnableComposition` 以可选 `Pick<HedgeLoopService,'beginShutdown'|'stop'>` 保持旧 fake 兼容。

HTTP 投影固定为：

```ts
// 201 预检
{ id, state: 'PENDING_CONFIRMATION', input, preflight }
// 202 确认
{ accepted: true }
// 200 查询；loop 不含数据库内部 version，字段经过原安全投影
{ loop: { id, state, input, confirmedAt, createdAt, updatedAt, issue },
  progress: HedgeLoopProgress,
  latestBatch: { batchNumber, strategy, preflight, orders, actualFills } }
```

已创建父任务必有首轮，故 latestBatch 非 null；在批间预检失败时仍指最后已完成轮，不把它显示为失败轮。issue 明确下一轮轮号。latestBatch 的四项交易数据沿用原单次详情的字段、数量及错误合同；接口不返回全部批次。

原 `GET /api/hedges/:id` 仅对循环子任务增加顶层 `loopId`；独立单次响应保持原形状。循环 GET 的 latestBatch 已由父 ID 绑定，不重复添加该字段。前端原详情校验器接受可选 loopId 并阻止单独确认；这是明确的前后端联动，不能只在 UI 猜归属。

- [x] 写三路由失败测试：正确的201/202/200；严格字段/类型、缺风险确认、未知ID、锁忙、子任务独立确认；子详情的loopId正确且独立单次响应没有该字段；Host/Origin/CSP/no-store、脱敏及 method/path/query/body 失败日志；错误分别映射400/403/404/409/422/500，关停拒绝为503。
- [x] 写无副作用读取测试：fake gateway 设置所有方法一旦调用即抛错，GET 循环仍只读同一库成功；快照内累计与最新轮一致，未完成子任务成交不计入完成量；未知数量不伪造为零。
- [x] 写组合/关停测试：注入 fake env、fake gateways 与临时库；HTTP 与 monitor 共用一个 service/repository；启动前失败不访问 exchange；关停第一步关闭循环新认领，再停止定时监控、等待循环在途和 HTTP 后台任务，最后关闭库。
- [x] 执行 `npm run build && node --test dist/tests/http/hedge-loop-routes.test.js dist/tests/http/server.test.js dist/tests/main.test.js`，确认失败，再实现路由。`registerHedgeLoopRoutes` 接受 FastifyInstance、service/repository 和 server 局部边界函数；复用 sendHttpError、publicPreflight、单次详情投影与原后台 task 集合，不重新写一个错误处理/日志系统。
- [x] 在 main 的同连接仓储、coordinator 创建后构造循环服务，注入 monitor 第四参数和 server；关停入口立即调用 beginShutdown，所有清理失败仍按原聚合错误继续释放资源，不允许库先关闭。
- [x] 复跑上述测试及 `node --test dist/tests/http/runtime-status.test.js dist/tests/logging/*.test.js`，预期通过；提交 `feat(http): expose and compose serial hedge loop operations`。

## Task 6：原生页面的循环参数与进度

**文件：** 新增 `public/hedge-loops.js`、`tests/http/hedge-loop-ui.test.ts`；修改 `public/index.html`、`app.js`、`styles.css` 和现有 server 浏览器 harness。

**消费/产出：** 消费 Task 5 固定响应形状。`hedge-loops.js` 提供循环控制器，封装在自身作用域；app.js 通过显式回调复用 requestJson、预检/单次详情校验、错误展示和当前轮渲染，不复制现有两千行校验器。两个 defer 脚本按依赖顺序加载，旧浏览器 harness 同步读取脚本，不以测试绕过真实加载顺序。

- [x] 用 node:vm 的 DOM/fetch/fake timer 写失败测试：默认单次，切换循环显示总量/每轮量；任何输入或任务类型变更清空可确认预览和勾选；加载循环只恢复展示，不自动确认。
- [x] 写进度及错误测试：显示3.8/10、当前第5轮及本轮残差；超额0.005、尾差停止、failed子任务均准确；不能用 Number 重新累计或截成100%。新错误码/hedge-loop subject、长证据和纯文本渲染覆盖。
- [x] 写请求竞争测试：确认双击只有一个请求；确认响应丢失后查同一ID，不自动新建；旧ID或旧参数的迟到响应不能覆盖新页面；5秒轮询不重叠，失败保留并标旧快照过期，离开页面清理定时器/中断读取，不发交易写请求。
- [x] 执行 `npm run build && node --test dist/tests/http/hedge-loop-ui.test.js dist/tests/http/server.test.js`，确认失败，再增加单次/循环选择、明确的加载类型、循环确认文案和总进度区域；复用现有当前轮订单展示，独立子任务加载时确认按钮禁用。
- [x] 维护后端/前端响应合同一致：按输入冻结身份，严格验证状态、十进制字符串、时间及 issue；原单次详情新增可选loopId校验和归属状态，清空预览时一并清除。loop进度由服务端计算，前端不能凭局部子任务重新推导整批完成。当前轮证据继续走原校验器，以该子任务自己的请求/有效目标为准，不能拿总量T或上限B代替末轮目标；覆盖末轮目标0.2、实际0.205的合法响应。
- [x] 复跑本任务测试及 `node --test dist/tests/http/status-ui.test.js`；提交 `feat(ui): show serial hedge loop controls and progress`。

## Task 7：恢复故障验收与操作说明

**文件：** 新增 `tests/acceptance/hedge-loop.test.ts`，扩展 fake fixture；修改 `README.md`、`docs/usage/operator-guide.md`、`docs/manual/feature_list.md`。新增 `docs/superpowers/reports/2026-10-17-serial-hedge-loop-verification.md` 记录实施后的证据，不在计划阶段预填通过结果。

**消费/产出：** 消费全部生产模块，通过真实组合和 HTTP inject 形成可恢复任务；产出跨模块故障验证与面向操作员的说明。

- [x] 在正确故障关口建立验收案例：正常10轮、0.8导致额外尾轮、2.5/1、合法报价币超额、不可交易尾差、失败轮次停止、三种执行模式和两交易所角色互换。独立手算期望，fake预算/单位必须真实守恒。
- [x] 构造外部成功而调用方丢响应：fake远端账本先保存订单再抛网络错误，查回暂时缺失后变为可见；断言仍只创建一次原 client ID，父任务不生成替代轮。构造外部成功但快照落库失败，恢复后仅查回同一订单并正确累计。
- [x] 用临时文件库关闭/重新组合模拟进程替换，逐一覆盖：父pending、子pending已关联、子EXECUTING无订单、订单planned未决、子HEDGED父未推进、父终态。首轮完整走真实预检/确认，不用直接UPDATE伪造“已证明故障”；确需预置状态的测试标为种子状态测试。
- [x] 注入事务提交响应未知、回滚核验失败、父循环诊断失败与子任务恢复并行、预检悬挂后关停；检查原执行次数、所有订单ID、关联轮号、累计量和原库迁移证据，不仅检查父状态。
- [x] 执行 `npm run build && node --test dist/tests/acceptance/hedge-loop.test.js dist/tests/acceptance/hedge-opening.test.js dist/tests/acceptance/quote-budget.test.js`。新案例先确认有意义的失败；若已通过，记录已覆盖事实，不制造假失败。出现缺陷回到所属 Task 修正并跑相应检查。
- [x] 更新说明：一次确认整个循环、关闭页面/重启继续、每轮重新预检、市场和账户约束固定、目标与实际差异、尾差/失败处理、无自动重发或重新激活；说明新三接口和v5原子迁移，保留原独立单次流程与备份要求。
- [x] 复用实施开始时的工具核验结果，环境或依赖变化时再核验；运行 `npm test`，预期退出0且fail=0。验收报告写命令、退出码、关键输出、fake/临时数据边界和仍需人工处理的情况。不通过则不声称完成。
- [x] 按执行工作流做代码审查与修复；全部 Task 的实现与验证完成后的 final/whole-branch code review，按 `global-conventions` 强制使用 `affected-path-review`，结论定位到文件和符号。该要求不扩展到逐任务或 plan/spec 审查；不得把文档自检替代交易代码审查，也不得擅自启动未获适用指令授权的子代理。
- [x] 按 `verification-before-completion` 核实完成声明的证据；收尾沿用仍适用于当前改动的验证结果，仅在后续修改、失败或未解决问题使证据不足时补跑相应检查，不为串联技能重复执行验证。随后完成 `consistency-check`、`post-verification-check`，核对spec、全部checkbox、代码、HTTP/UI、说明与配置；仅在全部任务完成后标记实施完成。
- [x] 提交 `test(hedge): verify loop recovery and document operation`；按 `finishing-a-development-branch` 完成交付，原功能交付不自行推送或合并；本次按用户后续明确指令合并到 main，不推送。

## 验证前置与交付判据

实施开始时由 `using-git-worktrees` 确保隔离，保留现有未提交规范和其他设计。按项目要求显式选择并核验模型仅适用于实际使用子代理时；主代理逐项执行不需要创建子代理。

开始前执行 `node --version`、`npm --version`、`npm run build`；计划阶段读到的运行时为 Node v26.0.0、npm 11.12.1。使用 `node --input-type=module -e 'import Database from "better-sqlite3"; const db = new Database(":memory:"); db.prepare("SELECT 1").get(); db.close();'` 检查本机 native ABI；不得以启动真实服务来检查。缺依赖或ABI不匹配按工具核验规则解决，不静默跳过测试，不执行真实 npm start。

风险覆盖映射：

| 风险 | 首要验证位置 |
| --- | --- |
| 实际量、预算/基础币、合约乘数、极值与尾差 | Task 1、4、7 |
| 全对账与父终态、迟到矛盾、未决子任务归属 | Task 1、2、4、7 |
| 重复确认、并发调度、父子原子认领 | Task 2、3、4、5、7 |
| 规则/资金漂移、独立确认绕过 | Task 2、3、4、5 |
| 崩溃、未知提交、外部成功本地失败、停机竞争 | Task 2、4、5、7 |
| 只读性、Host/Origin、敏感证据、前端过期响应 | Task 1、5、6 |
| 老库迁移与原单次/报价币/监控回归 | Task 2、5、6、7 |

规格覆盖：§1—2 对应全局约束及文件边界；§3 对应 Task 1/4；§4—6 对应 Task 1—4；§7 对应 Task 4/5/7；§8 对应 Task 5/6；§9 对应 Task 1—6；§10 对应各任务矩阵及 Task 7；§11 对应当前计划授权边界和最终交付。

计划提交前只验证文档、链接、覆盖关系与接口一致性；未执行上述生产实现或交易测试，不据此宣称功能已实现。用户已于 2026-10-17 授权在独立 worktree 执行；各 Task 状态以复选框和执行记录为准。

## 原功能分支实施收口（2026-10-17，历史阶段）

七个Task已完成。数量、存储、确认、推进、HTTP、页面和组合验收均已提交，最终业务修复为 `672ce94`；最终Node20 `npm test` 退出0，2173/2173通过。全路径审查的两项Important已修复并复审关闭，最终Critical0/Important0/Minor0；一致性检查通过。

`post-verification-check` 在一致性检查后重新读取本计划全文，按代码、逐任务报告、已提交记录及最终验证证据核对全部50项：原先40项已勾选，本次补勾Task7的10项，剩余0项。组合验收、响应丢失/文件库恢复、真实事务故障、操作说明、全仓测试、代码审查、验证链及Task7提交均有对应证据，详见[验收报告](../reports/2026-10-17-serial-hedge-loop-verification.md)。

当时按 `finishing-a-development-branch` 保留 `codex/serial-hedge-loop-20261017` 与 `.worktrees/serial-hedge-loop` 供用户接续；不推送、不合并。用户更新的编码规范保留为未提交改动，不混入本任务提交；主工作区其他变更未动。

后续用户已授权合并，当前适用的整合版本、验证和交付见顶部合并补充及其验收报告。

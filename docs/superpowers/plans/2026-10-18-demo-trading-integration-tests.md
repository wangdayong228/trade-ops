# 模拟盘隔离接入与对冲故障验收实施计划

> 对执行者：必需技能为 `executing-plans`，逐任务顺序执行并跟踪 checkbox。若用户明确选择子代理执行，再使用 `subagent-driven-development`，同时满足 AGENTS.md 的模型要求。

**目标：** 接通严格隔离的 Bitget / OKX 模拟盘运行环境，补齐确定性的对冲故障证据，交付操作员可以独立执行的模拟盘验收手册。

**架构：** 复用现有 CCXT、同进程交易服务与 SQLite；以共享环境配置贯穿凭证、交易、风险、数据库恢复及页面标识。默认关闭模拟验收中的资金费率后台采集和外部通知；用独立 fake 账本和真实子进程退出验证未知提交的恢复，不增加常驻服务。

**技术栈：** Node >=20（验证使用 20.19.4）、项目 TypeScript、node:test、CCXT 固定 4.5.68、better-sqlite3、decimal.js、Fastify、Pino、原生页面；不增加 npm 依赖或官方 SDK。

状态：用户于 2026-10-18 明确批准 Tasks 1–7 并授权独立 worktree 离线实施；不联网验收、不合并、推送或部署。计划调查基线 `a405f1b`；实施起点 `cc6b788`。

依据：[测试设计](../specs/2026-10-18-demo-trading-integration-test-design.md)、[决策记录](../specs/2026-10-18-demo-trading-integration-test-design-decision-trace.md)、[代码规范](../../standards/code-rules.md)、[代理边界](../../../AGENTS.md)。本文落实设计，不改变既有对账、一次 GTC、串行循环或手续费口径。

## 全局约束

- 所有代理执行的测试与进程检查仅用合成 env、fake gateway/transport、临时或内存 SQLite；不读取真实凭证、`.env` 或业务库，不访问任何交易所 API，不下单/撤单，不改账户模式/杠杆，不发通知。
- 模拟盘联网验收由操作员执行。本计划的代码完成与离线通过，不能写成模拟盘验收通过。
- 实施开始时用 `using-git-worktrees` 建立隔离工作区；不修改共享 node_modules，不升级 CCXT，不 push、部署或自动合并。
- 编写错误时用 `fail-fast-with-evidence`；失败须包含本次检查、期望、实际及脱敏原因。凭证只报告 missing/present-but-invalid，不输出值。
- 新能力先写有意义的失败测试，再最小实现；既有行为测试直接通过则如实记录。复用既有测试，只补缺口，不重写交易状态机。
- 对账未完成不写终态、不授权 GTC；未知提交只查原 ID；已有 GTC 不换单；前轮未可靠 HEDGED 不追加下一轮；所有数量按精确基础币成交计算，忽略手续费但单列净变化。
- 计划依全局规则仅列接口、断言、编辑步骤和验证命令，不预写生产实现。每个任务完成 focused 验证与审查后独立提交。

## 文件与职责

| 文件 | 职责与任务 |
| --- | --- |
| 新建 `src/config/exchange-environment.ts` | 环境/非秘密账户别名、模拟启动 env 白名单；Task 1 |
| 修改 `src/config/exchange-credentials.ts`、`src/logging/logger.ts` | 按环境取专用凭证、统一秘密脱敏；Task 1 |
| 新建 `src/storage/sqlite-runtime-binding.ts` | 独立校验模拟库绑定与初始化门禁；Task 2 |
| 新建 `src/exchanges/ccxt-environment.ts` | CCXT 模拟设置及最终请求环境检查；Task 3 |
| 修改 `src/exchanges/ccxt-exchange-gateway.ts`、`src/exchanges/ccxt-request-control.ts`、`src/position-risk/ccxt-risk-source-factory.ts` | 交易/查单/风险统一环境和共享请求预算；Task 3 |
| 修改 `src/main.ts`，新建 `src/demo-main.ts` | 插入数据库门禁、专用模拟入口、后台来源隔离；Task 4 |
| 修改 `src/operations/runtime-status.ts`、`src/http/server.ts`，新建 `src/http/runtime-environment-routes.ts` | 公开非秘密环境信息、资金同步 DISABLED 的真实状态；Task 4 |
| 新建 `public/runtime-environment.js`，修改四个现有 HTML 与各自 CSS | 共用环境标识；Task 4 |
| 修改 `package.json`、`.env.example`，新建 `.env.demo.example` | 新入口脚本及配置用途，不变更依赖；Task 4 |
| 新建 `tests/acceptance/hedge-integrity.test.ts` | 独立远端账本的组合故障断言；Task 5 |
| 新建 `tests/support/durable-fake-order-ledger.ts`、`tests/support/hedge-crash-child.ts`、`tests/acceptance/hedge-crash-recovery.test.ts` | 父进程独立持久账本、子进程故障检查点、退出恢复；Task 6 |
| 新建 `docs/usage/demo-integration-test-guide.md`、`docs/superpowers/reports/2026-10-18-demo-trading-offline-verification.md` | 操作员步骤、逐例结果与覆盖索引；Task 7 |

四个页面为 `public/index.html`、`public/hedges.html`、`public/status.html`、`public/position-risk.html`；对应 CSS 是 `styles.css`、`hedges.css`、`status.css`、`position-risk.css`。新测试放在既有 `tests/*/*.test.ts` 层级，自动纳入 `npm test`；support 子进程不命名为 `.test.ts`。

## 执行准备

- [x] 在新 worktree 中核对 `git status --short`、当前 commit、`node --version`、`npm --version` 和锁定 CCXT 版本；验证命令固定使用 Node 20.19.4，不 rebuild 共享原生依赖。
- [x] 用显式 Node 路径运行实施前 `npm test`，保存命令、退出状态和总数；不得把历史全仓结果当作本分支基线，也不运行真实入口做 smoke。
- [x] 按职责顺序执行 Tasks 1–7。以下每组测试均先 `npm run build` 再运行编译产物；新增能力记录有效 RED/最终 GREEN，修改后只扩大到必要的相关回归，最终 Task 7 全仓收口。

## Task 1：建立环境配置与凭证隔离

**文件：** 创建环境模块及 `tests/config/exchange-environment.test.ts`；修改凭证模块、日志模块和 `tests/logging/logger.test.ts`。依赖：无。

**提供给后续任务的接口：**

```ts
export type ExchangeEnvironment = 'production' | 'demo';
export interface RuntimeIdentity {
  readonly environment: ExchangeEnvironment;
  readonly accountAliases: Readonly<Record<'bitget' | 'okx', string>>;
}
export function readExchangeEnvironment(env: NodeJS.ProcessEnv): ExchangeEnvironment;
export function readRuntimeIdentity(env: NodeJS.ProcessEnv): RuntimeIdentity;
export function resolveDemoRuntimeEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
```

`loadExchangeCredentials(exchangeId, env)` 保持现有调用签名，内部按环境选择命名空间。配置合同如下：

| 配置 | 精确行为 |
| --- | --- |
| `TRADING_ENVIRONMENT` | 普通入口缺失仍为 production；只接受 production/demo。模拟入口必须显式为 demo，缺失/非法立即失败 |
| `TRADING_DEMO_BITGET_API_KEY` / `TRADING_DEMO_BITGET_SECRET` / `TRADING_DEMO_BITGET_PASSWORD` | demo 的 Bitget 专用三项；缺失时绝不回退 `TRADING_BITGET_*` |
| `TRADING_DEMO_OKX_API_KEY` / `TRADING_DEMO_OKX_SECRET` / `TRADING_DEMO_OKX_PASSWORD` | demo 的 OKX 专用三项；缺失时绝不回退 `TRADING_OKX_*` |
| `TRADING_DEMO_BITGET_ACCOUNT_ALIAS` / `TRADING_DEMO_OKX_ACCOUNT_ALIAS` | demo 必填、长度 1–64、仅 ASCII 字母/数字/下划线/短横线；production 沿用交易所 ID 作为本地别名 |
| `TRADING_DATABASE_PATH` / `PORT` | demo 必填；库路径须绝对路径、无首尾空白且不得指向默认业务库（包括可解析的路径别名），端口须与默认 3000 分离；普通入口沿用当前规则 |
| `HOST` / `TRADING_EXCHANGES` | 沿用回环限制和当前两所集合校验 |
| `TRADING_POSITION_RISK_ENABLED` / `TRADING_POSITION_RISK_CONFIG_PATH` | 只读风险专项沿用配置；默认关闭 |

模拟入口仅复制上表允许项到新的 env 对象；不自动加载任何 dotenv 文件，不复制正式凭证、钉钉、NODE_OPTIONS、代理或其他继承项。业务代码仍从传入 env 获取值，不新增 process.env 隐式回退。账户别名是操作员声明，不是交易所账户认证证明；换成另一账户必须更换别名和新库，不能伪称系统已核实 key 属于哪个账户。

- [x] 先写测试：两套互不相同的合成凭证同时存在；demo 只取 demo；删掉 demo 一项但保留 production 值仍失败；非法环境在加载凭证前失败；空白密码只报字段状态；模拟入口缺 demo/库路径/端口或非法别名时失败。
- [x] 测试白名单输出没有正式凭证/钉钉字段，调用前后源 env 未修改；`configuredSecretValues` 覆盖正式、模拟和通知的全部合成秘密，错误/API/日志不会泄漏新增六项值。
- [x] 实施环境解析与命名空间选择；扩展现有脱敏清单，不新增凭证文件读取。已有普通入口的凭证行为继续通过。
- [x] 运行 `npm run build` 后执行 `node --test dist/tests/config/exchange-environment.test.js dist/tests/logging/logger.test.js dist/tests/exchanges/ccxt-gateway.test.js`；新增缺失能力先得到预期失败，最终 exit 0、fail 0。编译失败不记为行为 RED。
- [x] 提交 `feat(config): isolate demo exchange credentials`；审查重点为无正式回退和秘密输出。

## Task 2：增加数据库恢复前的环境绑定门禁

**文件：** 新建绑定模块与 `tests/storage/sqlite-runtime-binding.test.ts`。本任务只做独立模块，main 接线在 Task 4。依赖：Task 1。

**输入/输出：** 使用 `RuntimeIdentity`、现有 `Database.Database`；提供：

```ts
export type RuntimeBindingCheck = 'fresh-demo' | 'matched-demo' | 'unbound-production';
export function checkRuntimeBinding(db: Database.Database, identity: RuntimeIdentity): RuntimeBindingCheck;
export function bindFreshDemoDatabase(db: Database.Database, identity: RuntimeIdentity): void;
```

检查在取得 SQLite 单进程所有权后、策略仓储迁移/任何客户端构造前执行；绑定写入在新库仓储初始化完成后、其他组件构造前执行，两者之间无 await，保持同一连接所有权。

绑定表使用独立名称 `trade_ops_runtime_binding`：单例、绑定格式版本 1、environment 固定 demo、两个账户别名；严格校验表/列/约束及唯一一行，不接受同名 view/trigger 替代。绑定不含 key、签名、凭证摘要或远端请求。本期不改变业务 schema v6，既有严格业务校验不放宽。

规则：demo 仅接受完全空白的新库或匹配的 demo 绑定库；非空但无绑定的库一律拒绝，不从“没有订单”猜测它安全。production 可继续使用原无绑定库；只要存在 demo 绑定即拒绝。损坏、未知版本、账户别名不符及读取失败均拒绝，不自动修复或重新绑定。初次绑定事务失败即停止启动；留下无绑定非空库时保留诊断，不自动认领，操作员另建空测试库并保留故障文件。

- [x] 用临时库覆盖新库、匹配重启、两种环境互换、单个别名改变、非空无绑定旧库、同名异常对象、绑定缺/多行、版本/字段异常及 SQLite 读写失败。
- [x] 用合成旧 v6 库验证：demo 拒绝前业务行/版本/订单事件不变；production 原迁移与业务校验仍成立。新 demo 库初始化后可通过原仓储全部 schema 校验。
- [x] 实施检查与初次绑定事务；失败包含环境/非秘密别名的期望和实际、具体存储原因，不用通用“启动失败”覆盖它。
- [x] `npm run build`；`node --test dist/tests/storage/sqlite-runtime-binding.test.js dist/tests/storage/position-risk-main-integration.test.js`，预期 exit 0、fail 0。
- [x] 提交 `feat(storage): bind demo databases to runtime identity`；审查环境拒绝发生在恢复/交易所访问之前。

## Task 3：统一 CCXT 模拟语义与最终请求检查

**文件：** 环境适配模块、交易网关、请求控制、风险工厂；新建 `tests/exchanges/ccxt-environment.test.ts`，修改 `tests/exchanges/ccxt-request-control.test.ts`、`tests/exchanges/ccxt-gateway.test.ts`、`tests/position-risk/ccxt-risk-source-factory.test.ts`。依赖：Task 1。

**提供/消费接口：**

```ts
export function configureCcxtEnvironment(
  client: { setSandboxMode(enabled: boolean): void }, environment: ExchangeEnvironment
): void;
export function assertCcxtRequestEnvironment(
  exchangeId: 'bitget' | 'okx', environment: ExchangeEnvironment,
  input: RequestInfo | URL, init?: RequestInit
): void;
```

`controlledCcxtFetch` 的 options 新增可选 `environment: ExchangeEnvironment`，缺失保持 production；在发送 transport 前执行环境检查，保留原预算、超时、取消与 RISK 仅 GET 合同。交易和风险 factory 都传 `RuntimeIdentity` 对应环境/别名，不再各自推断。

- [x] 拦截真实 CCXT `fetchImplementation`，合成 key/原始响应验证：在首次请求前调用模拟设置；最终私有下单/查单/账户/持仓请求具有 OKX `x-simulated-trading=1` 或 Bitget `PAPTRADING=1`（大小写不敏感）；生产构造不带模拟头。
- [x] 在最终 transport 前故意移除/篡改模拟头，断言失败且底层 transport 次数为 0。根据本版本 CCXT 和现有 profile 建立精确的公私路径清单；demo 下未知路径拒绝，公共时间/市场接口按清单允许，不把无模拟撮合的公共行情描述成模拟资金。
- [x] 六个风险 raw GET、交易侧按 client ID 与 exchange ID 查询未结/已结订单、两种交易角色与三种模式均经过正确设置；拒绝/超时路径仍保留具体远端证据和秘密过滤。CCXT 内部不得隐藏重发 createOrder，独立捕获最终 POST 次数。
- [x] 实施共享 helper 与工厂接线；`productionExchange` 改为能准确表达双环境的内部名称，已有注入 `CcxtExchangeLike` 的 fake 测试不要求伪造 SDK 模拟方法。不复制两套网关或引入官方 SDK。
- [x] `npm run build`；`node --test dist/tests/exchanges/ccxt-environment.test.js dist/tests/exchanges/ccxt-request-control.test.js dist/tests/exchanges/ccxt-gateway.test.js dist/tests/position-risk/ccxt-risk-source-factory.test.js`，exit 0、fail 0；提交 `feat(exchange): enforce demo semantics across ccxt clients`。

## Task 4：接通专用入口、后台隔离和环境标识

**文件：** main、demo-main、runtime-status、server、环境只读路由、四页与 CSS、共用 banner、package/config 模板。测试：修改 `tests/main.test.ts`、`tests/http/runtime-status.test.ts`；新建 `tests/demo-main.test.ts`、`tests/http/runtime-environment.test.ts`、`tests/http/runtime-environment-ui.test.ts`。依赖：Tasks 1–3。

**接口合同：**

```ts
// src/demo-main.ts：只在真实 entrypoint 才运行，不在 import 时启动。
export function runDemo(options?: RunOptions): Promise<StartedService<ServiceComposition>>;
// GET /api/runtime-environment 只读白名单输出，不含路径、凭证或内部错误栈。
interface PublicRuntimeEnvironment {
  environment: 'production' | 'demo';
  accountAliases: Readonly<Record<'bitget' | 'okx', string>>;
  fundingRateSyncEnabled: boolean;
  externalNotificationsEnabled: boolean;
}
```

`runDemo` 无显式 env 时只对白名单处理后的 process.env 使用新解析器；有显式 env 的自动化测试只处理该合成对象，再调用 `run({ ...options, env })`，不得经过默认 dotenv 加载。`composeService` 与有显式 env 的 `run` 也必须应用相同 demo 隔离，不能绕过专用入口用正式字段或恢复旧库。

无显式 env 的普通 `run` 仅供原 production 流程：若进程环境已声明 demo，在默认 dotenv 读取前拒绝；若原生产 dotenv 读取后才发现 demo，也在构造客户端前拒绝并指向专用入口，不宣称已经撤销该次文件读取。由此区分“模拟入口从不加载 dotenv”和“普通入口误配后安全阻断”，不编造普通入口的零读取证明。

- [x] 先写组合测试，捕获 factory/monitor/recovery/listen 调用计数。绑定失败时全部为 0；第二进程争库仍在 gateway 构造前失败；默认 dotenv loader 在模拟入口的调用次数为 0。新增测试仅读取测试生成的文件。
- [x] main 依序执行环境/路径/凭证配置校验→单进程所有权→绑定检查→仓储初始化→初次绑定→其他工厂→恢复/启动。对创建后失败执行既有清理，保留主错误及清理错误，不能用清理成功伪造启动成功。
- [x] demo 不构造资金费率 CCXT 来源、不启动资金费率同步、不发通知；即使调用方同时提供合成正式/钉钉字段也不能产生外发。提供诚实的 disabled lifecycle，资金费率状态支持 `DISABLED`，不产生假的“发现成功”；现有 production 默认启动保持。风险默认关闭，显式开启时仅用 Task 3 的 demo 来源。
- [x] 新只读路由返回上面的冻结非秘密字段；GET 对 gateway 调用/业务写入均为 0。四页用一份 JS 显示“模拟盘 / 正式盘”、别名及后台关闭提示；读取失败显示环境未知，不能默认成某一环境；只用 textContent，防止别名成为 HTML。
- [x] 补 `start:demo` 脚本 `node dist/src/demo-main.js`；配置模板只有说明和占位，明确 `.env.demo.example` 不会自动加载。stdout 日志加入可脱敏的环境字段，操作员将输出保存到独立验收日志目录；不新增日志服务。
- [x] `npm run build`；`node --test dist/tests/main.test.js dist/tests/demo-main.test.js dist/tests/http/runtime-status.test.js dist/tests/http/runtime-environment.test.js dist/tests/http/runtime-environment-ui.test.js dist/tests/http/status-ui.test.js`，exit 0、fail 0；提交 `feat(runtime): add isolated demo startup and environment display`。

## Task 5：补齐独立账本的对冲完整性组合测试

**文件：** 新组合测试；复用 `tests/support/hedge-loop-fixture.ts` 的 `loopGateways` / `installLoopOrderLedger` / `partialLoopFill`，需要增强时只扩展 fake 控制，不在生产协调器加入测试开关。保留既有 strategy、acceptance、monitoring 和 notification 测试。依赖：Task 4。

先在交付报告建立 O01–O15 → 文件/测试符号/关键断言索引，再决定补哪些用例。已知已有六组合、十轮、响应丢失、文件库重组、父诊断失败和精确残差测试，不复制相同覆盖。

- [x] 每个新增组合通过 `composeService` 与真实预检/确认/协调器/对账器/仓储路径产生订单；独立 fake 账本记录每次提交尝试。不得直接 UPDATE 策略状态来伪造恢复。
- [x] 必补并发组合：现货 1 / 合约 0.6 → 原 GTC 0.4 → GTC 累计 0.1 → 多次/并发恢复 → 同 ID 累计 0.4；以及反向残差。期望取独立常量：部分成交时累计 1 / 0.7、残差 0.3、GTC 提交次数 1、总订单 3、轮数 1；不能再提交 0.3。最终 1 / 1，完全对账后才能进入下一轮。
- [x] 上述期间交叉注入提交响应丢失、原单暂不可见、attach 失败、重复确认、父记录诊断失败；每一步核对本地和远端 ID 集合不增、未知时非终态、无替代 GTC。费用导致净到账差异用合成成交证据独立解释，不能改变毛成交配平规则。
- [x] 复核市价 open/unknown、closed 少于目标、取消带成交、GTC 撤/拒、双零/单零、缺均价、精度/最小金额的下/等/上界、数据矛盾、漂移、终态、只读请求和监控过期断言；已有用例不足才补。发现实现违反已批准不变量时，先记录失败路径和 RED 再作限定修复，不降低断言。
- [x] `npm run build`；`node --test dist/tests/acceptance/hedge-integrity.test.js dist/tests/acceptance/hedge-loop.test.js dist/tests/acceptance/hedge-opening.test.js dist/tests/acceptance/quote-budget.test.js dist/tests/strategy/hedge-coordinator.test.js dist/tests/strategy/hedge-reconciliation.test.js dist/tests/strategy/order-monitor.test.js`，exit 0、fail 0；提交 `test(hedge): prove one residual order across recovery paths`。

## Task 6：增加真实进程退出的五个恢复检查点

**文件：** durable-fake-order-ledger、hedge-crash-child、hedge-crash-recovery 测试。依赖：Tasks 4–5。

**边界：** 父测试进程持有独立的临时“远端账本”SQLite；交易服务子进程持有另一份临时业务 SQLite。子进程只通过 IPC 调用 fake 远端，所有 create 尝试先在父账本事务中记录再返回；查单读取该账本。杀掉交易子进程不杀掉远端账本，不启动 HTTP 交易所替身或任何外网服务。

```ts
export type CrashCheckpoint = 'authorized' | 'planned' | 'remote-accepted'
  | 'gtc-partial' | 'child-hedged';
export interface DurableFakeOrderLedger {
  create(exchangeId: 'bitget' | 'okx', request: OrderRequest): OrderSubmissionReceipt;
  find(exchangeId: 'bitget' | 'okx', clientOrderId: string): OrderSnapshot | null;
  attempts(): readonly { exchangeId: 'bitget' | 'okx'; clientOrderId: string }[];
  snapshots(): readonly OrderSnapshot[];
  updateSnapshot(snapshot: OrderSnapshot): void;
  close(): void;
}
export function openDurableFakeOrderLedger(path: string): DurableFakeOrderLedger;
```

接口类型取现有 domain 定义。实现使用真实持久记录、独立 ID 和成交常量；`updateSnapshot` 仅推进 fake 远端成交，不改本地业务状态。遇到重复 create 必须记录第二次尝试并令测试失败，不能用账本去重把 bug 隐藏。子进程 IPC 只传合成数据、原任务 ID 和检查点，不传环境变量全集。

- [x] 先实现测试专用账本与 IPC fixture，并测试“重复提交次数可见、账本重开内容保留”。子进程以 `process.execPath` 启动编译后的 support 文件，使用固定合成 env，不 spread 父 process.env；初始化阶段把任何未注入的 fetch 设为立即失败。
- [x] 使用真实公开方法驱动预检与确认，通过 fake 请求屏障或测试专用方法包装固定五个点：授权已保存但未计划、计划已保存、远端受理但未 attach、GTC 部分成交、子 HEDGED 但父未推进。不得在生产代码新增 crash 参数，也不得用随机 sleep 判定已到检查点。
- [x] 父进程取得检查点/账本持久提交证据后发 SIGKILL，等待子进程确实退出，再用原业务库重开。检查点等待和退出都有短超时及失败清理；超时是失败，不能 skip 或当作已覆盖。
- [x] 分点断言：无计划可正常计划一次；已有计划只查原 ID（未真正发出的计划可能保持未知，不自动重发）；远端受理只查回；部分 GTC 仍等原单；已可靠 HEDGED 的子任务只允许追加唯一下一轮。每点核对提交尝试次数、所有原 ID、累计量及前后轮顺序。
- [x] 进程退出案例至少覆盖并发市价原单、GTC 及父子推进；Task 5 覆盖三模式和双角色的完整组合。不把五个检查点乘成无必要的全部笛卡尔积，不声称验证了硬件断电。
- [x] `npm run build`；`node --test dist/tests/acceptance/hedge-crash-recovery.test.js`，要求所有检查点实际触发且 exit 0、fail 0、skip 0；提交 `test(recovery): verify durable hedge state after process kill`。

## Task 7：交付离线证据与操作员验收手册

**文件：** 新手册与离线报告；同步 `README.md`、`docs/usage/operator-guide.md` 的模拟入口/验证边界链接。依赖：Tasks 1–6。

- [x] 手册写明配置准备、专用 Demo key 由操作员保管、隔离库/端口/日志、双所能力逐项门禁、实际可用启动命令和环境显示；不要求上传 key，不复制真实配置。正式盘和模拟盘可能共域名，环境标签本身不是完整隔离证据。
- [x] 按设计 D01–D06 制作逐例表：六种单次组合、自然等待观察、至少一次活跃单次恢复、六组 2–3 轮和一组十轮、收尾。所有联网结果初始 NOT_RUN；风险/外部通知另给范围结论，不发送真实群消息。
- [x] 提供独立核账模板：应用完整对账、本地提交事实、两所 UI 成交三方比较；S、C、S-C、contractSize、费用/净变化、原 ID、UTC 时间、版本、结果和残差处置。GTC 不成交不是完成；人工补仓不能计为系统自动成功。
- [x] 写出故障收尾步骤：停止新增授权不等于循环停止；确认旧进程退出仍不代表远端撤单。沿原 ID 查清、人工处置后重核成交，不删库/改终态/新建循环绕过未知；恢复原持久授权前先审查。
- [x] 执行最终 `npm test`，日志保存到独立临时路径；记录完整命令、Node/CCXT 版本、commit、exit 0、tests/pass/fail/skip 与关键输出。检查 O01–O15 索引全部有证据，已覆盖案例注明复用出处；缺口如实 BLOCKED/NOT_RUN。
- [x] 最终代码审查使用全局规则要求的 `affected-path-review`，完成验证与一致性检查，再核对全部 checkbox；只按实际证据勾选。按技能核对本地分支范围后提交 `docs(testing): deliver offline evidence and demo acceptance guide`；不执行联网 D 系列，不声称通过模拟盘。

## 覆盖索引与执行完成条件

| 设计要求 | 责任任务与主要证据 |
| --- | --- |
| 技术栈、环境/凭证/数据库隔离、秘密输出 | Tasks 1–4；配置、绑定、CCXT transport、启动与页面测试；O13 |
| 六组合与计量、0.4 补单的部分成交及不重发 | Task 5 + 既有 gateway/acceptance；O01–O03、O07 |
| 响应丢失、本地保存失败、重复调用、父子诊断 | Tasks 5–6；O04–O06、O12 |
| 边界/异常/漂移、尾轮/超额/十轮 | Task 5 + 既有 strategy/loop；O08–O11 |
| 五个真实子进程退出检查点 | Task 6；O14，不复用“关闭文件后重组”冒充 |
| 监控未知/过期、通知失败与风险范围 | Task 5 的复核索引、Task 4 禁外发、既有 monitoring/notification/risk 用例；O15 |
| 模拟盘能力和 D01–D06、独立核账、收尾、放行 | Task 7 手册交接；操作员执行，不是代理开发任务 |

开发完成只表示 Tasks 1–7 的代码、离线证据和操作说明已交付，且最终全仓通过；完整模拟盘通过仍须操作员取得设计第 9 节规定的全部必需 D 系列证据。未支持的现货/查单接口不能用正式盘替代。

本次离线执行已完成，41 项 checkbox 均已核对证据。代码、审查与验证结果见[离线报告](../reports/2026-10-18-demo-trading-offline-verification.md)，联网步骤交接见[操作手册](../../usage/demo-integration-test-guide.md)。保留本地分支与 worktree，不合并、推送或部署。

# 开仓裸露敞口与拒单卡死修复设计

日期：2026-12-24

状态：三个缺陷均已征得用户同意并实现，见第 9 节。模拟盘确认事项见第 8 节末尾，尚未完成。

## 1. 目标与范围

修复三个会让开仓停在单边敞口、或让任务无法结束的缺陷：

| 编号 | 缺陷 | 后果 |
| --- | --- | --- |
| A | Bitget 现货市价买入按 USDT 预算成交，买到的基础币带零头，合约无法等量对冲 | `SPOT_FIRST` 留下整笔现货敞口；`CONCURRENT` 只差零头也判失败 |
| B | 合约补单被要求是整数张，比交易所规则更严 | Bitget 做合约腿时，不是整数个币的合约补单全部被拒 |
| C | 交易所明确拒单被当成“提交结果未知” | 任务永久停在 `EXECUTING`，另一腿的敞口没有终态提示 |

实现顺序为 B、C、A。只修 B 时，Bitget 现货市价买入的零头（A）仍会让任务失败；只修 A 时，`SPOT_FIRST` 搭配 Bitget 合约仍会被 B 拦下。

不在本次范围：平仓、自动撤单或改价、单边拒单后自动补救、手续费补偿、Bitget 统一账户、OKX 现货下单方式。

## 2. 现状事实

以下结论来自源码阅读，以及隔离副本中的离线复现。复现使用 fake 合约网关、内存 SQLite 和断网进程，没有访问任何交易所。

### 2.1 缺陷 A：零头

- `CcxtExchangeGateway.prepareOrder` 用“目标数量 × 卖价”算出 `quoteBudget`，按 USDT 金额提交。实际买到多少由成交价决定，几乎不会恰好落在合约步长上。
- `HedgeReconciliation.authorizeGtc` 要求残差是 `amountStep × contractSize` 的整数倍，否则写 `HEDGE_INCOMPLETE / HEDGE_RESIDUAL_NOT_TRADABLE`。

目标 0.01 BTC、合约步长 0.001 BTC 时：

| 模式 | 现货实际成交 | 结果 |
| --- | --- | --- |
| `SPOT_FIRST` | 0.010003 或 0.009998 | `HEDGE_INCOMPLETE`，没有提交合约单，整笔现货裸露 |
| `CONCURRENT` | 0.010003 或 0.009998 | `HEDGE_INCOMPLETE`，合约已成交 0.01，只差零头 |
| `SPOT_FIRST` | 0.01 | `HEDGED` |

现有测试没有暴露此问题：fake 成交多为整齐数量；`tests/acceptance/quote-budget.test.ts` 还把不可交易残差终止写成了预期行为。

### 2.2 缺陷 B：整数张

`authorizeGtc` 中的 `wholeContracts` 要求残差能被 `contractSize` 整除，`stepAligned` 已经按 `amountStep × contractSize` 校验过真实步长，两者不等价：

- 锁定版 CCXT 的 `bitget.js` 固定把合约 `contractSize` 设为 1，步长来自 `sizeMultiplier`（源码示例为 0.001）。于是 `wholeContracts` 等于要求残差是整数个 BTC。
- OKX 的 `lotSz` 单位是张。只要某合约的 `lotSz` 小于 1，也会误拒小数张。
- 预检 `normalizeCommonBaseQuantity` 和提交边界 `baseToCcxtAmount` 都接受小数张，只有补单授权拒绝。

| 合约规则 | 模式 | 残差 | 结果 |
| --- | --- | --- | --- |
| `contractSize=1`、步长 0.001 | `SPOT_FIRST` | 0.01、0.02 | `HEDGE_RESIDUAL_NOT_TRADABLE`，没有提交合约单 |
| 同上 | `CONCURRENT`，合约部分成交 0.004 | 0.006、0.016 | 同上，没有提交合约补单 |
| 同上 | 两种模式 | 1 | `HEDGED` |
| `contractSize=0.01`、步长 0.01 张 | `SPOT_FIRST` | 0.015（1.5 张） | `HEDGE_RESIDUAL_NOT_TRADABLE` |

`CONTRACT_FIRST` 的补单在现货侧，不受 A、B 影响。

### 2.3 缺陷 C：拒单

- `CcxtExchangeGateway.createOrder` 只在请求发出前失败时抛 `NoOrderSubmittedError`，交易所返回的错误原样抛出。
- `HedgeCoordinator.submitNew` 把其他异常一律记为 `order_submit_uncertain`。之后按 client ID 查不到订单，对账持续返回 `pending / SUBMISSION_UNCERTAIN`。
- 复现：`CONCURRENT` 下合约抛 `InsufficientFunds`，连续执行 20 轮后仍为 `EXECUTING`；合约只提交过 1 次，现货已成交 0.01。

不能只按 CCXT 异常类判断是否拒单。用锁定版 `handleErrors` 离线核对：

| 返回 | CCXT 异常 | 能否证明本单未创建 |
| --- | --- | --- |
| OKX 51008（余额不足） | `InsufficientFunds` | 能 |
| OKX 51016（client order ID 已存在） | `InvalidOrder` | 不能，原订单可能已在交易所 |
| OKX 50004（超时） | `RequestTimeout` | 不能，官方说明不代表成败 |
| Bitget 43012（余额不足） | `InsufficientFunds` | 能 |
| Bitget 40786（clientOid 重复，用合成响应核对） | `ExchangeError` | 不能 |
| Bitget 40015（系统异常，请重试） | `ExchangeError` | 不能 |

## 3. 技术栈

全部沿用现有选型，不新增依赖，不改最低版本。

| 技术 | 用途 | 版本依据 | 状态 |
| --- | --- | --- | --- |
| Node.js、TypeScript | 服务与严格类型检查 | 当前 `package.json` | 沿用 |
| CCXT | 构造 FOK 请求、解析订单与错误 | 固定 4.5.68 | 沿用 |
| decimal.js | 价格、数量精确计算 | 当前 `package.json` | 沿用 |
| SQLite / better-sqlite3 | 订单与策略持久化，不改 schema | 当前 `package.json` | 沿用 |
| node:test | 离线测试 | 当前 `package.json` | 沿用 |

## 4. 缺陷 A：Bitget 现货首单改为 FOK 限价

### 4.1 方案比较

| 方案 | 效果 | 代价 | 结论 |
| --- | --- | --- | --- |
| 1. 带保护价的 FOK 限价单，按基础币下单 | 要么恰好成交目标数量，要么零成交，零头从源头消失；等量对冲规则不变 | 盘口深度不足或价格快速上涨时会零成交 | 推荐 |
| 2. 同样的限价，改用 IOC | 成交机会更高 | 部分成交仍会产生零头，缺陷没有消除 | 不采用 |
| 3. 保留市价单，合约按步长向下取整，剩余记为尾差 | 成交机会最高 | 每轮留下最多一个步长的敞口，循环会累积；须推翻“禁止舍入残差”，并修改对账、存储、循环、监控、HTTP、UI 和完成定义 | 不采用 |
| 4. 禁止 Bitget 现货使用 `SPOT_FIRST` 和 `CONCURRENT` | 改动最小 | 去掉已批准的功能 | 不采用；可作为修复上线前的临时规避 |

Bitget 官方现货下单文档写明：限价单的 `size` 是基础币数量，`force` 支持 `fok`。锁定版 CCXT 已离线核对：请求生成 `orderType=limit`、`force=FOK`、`size=0.01`；全部成交解析为 `closed`，未成交解析为 `canceled` 且成交为 0。

### 4.2 订单合同

仅 Bitget 的新建 `SPOT_MARKET` 订单改变。OKX 现货、两家合约首单和全部 GTC 补单不变。

- 请求为 `type: 'limit'`、`timeInForce: 'FOK'`，`baseQuantity` 等于 `effectiveBaseQuantity`，必须有 `price`，不得有 `quoteBudget`。
- `OrderRequest.timeInForce` 扩为 `'GTC' | 'FOK'`。FOK 只允许用于这一角色。
- 角色名 `SPOT_MARKET` 保留，含义为“现货首单”。改名需要迁移数据库角色约束，没有额外收益。
- 快照使用普通基础币分支，不再产生新的报价币快照。

### 4.3 保护价

- `P = floor(ask × (1 + r), priceStep)`，`ask` 缺失时沿用现有规则使用 `last`。
- `r` 是保护幅度，由环境变量配置，默认 0.5%，见下表。`P` 是最高可接受买价，实际成交价由盘口决定，不应高于 `P`。
- 用精确十进制计算；`P` 必须为正、对齐 `priceStep` 且不低于参考价，否则本批零提交。
- 网关 `prepareOrder` 把协调器的市价首单转换为 FOK 限价单并计算 `P`，协调器将结果随订单计划落库；协调器的 `marketRequest` 不变。提交时使用已落库价格，不重新取价。
- `CONCURRENT` 继续先准备两份请求，再一次保存两个计划。准备失败时两腿都不提交。

保护幅度配置：

| 项目 | 规则 |
| --- | --- |
| 环境变量 | `TRADING_BITGET_SPOT_PROTECTION_PERCENT` |
| 单位与默认值 | 百分数；未设置时为 `0.5`，即 0.5% |
| 合法值 | `0` 到 `5` 的规范十进制数，最多两位小数；`0` 表示最高只按参考价买入 |
| 非法值 | 启动失败，返回 `CONFIG_FIELD_INVALID`，说明字段、期望范围和实际类别；不回退到默认值 |
| 生效方式 | 启动时读取一次，修改后重启生效；启动日志输出当前值 |
| 作用范围 | 全部 Bitget 现货首单共用；预检资金检查与保护价计算使用同一个值 |

上限 5% 用于防止误填。交易对自身的限价范围可能更窄，超出时由交易所拒单并按第 6 节处理。已落库订单的价格不受配置变化影响；重启后，待确认任务的复检和循环后续轮次使用新值。

本次不提供页面上的逐任务设置：那需要把幅度加入预检、确认、循环和持久化合同，超出缺陷修复所需范围。

### 4.4 资金检查

限价单可能按 `数量 × P` 冻结资金。`SPOT_FIRST` 和 `CONCURRENT` 的 Bitget 现货腿，预检要求由 `数量 × last` 改为 `数量 × ask × (1 + r)`，`ask` 缺失时用 `last`，与第 4.3 节共用取价规则；不足时沿用 `BALANCE_INSUFFICIENT`。`last` 与 `ask` 取自同一次行情，展示的参考价和名义金额检查仍用 `last`。`CONTRACT_FIRST` 的现货腿是 GTC，不使用 FOK，仍按 `数量 × last` 检查。预检到提交之间价格仍可能变化，届时交易所会拒单，由第 6 节处理。

### 4.5 零成交时的行为

沿用既有对账规则，不新增状态：

| 模式 | FOK 零成交后 | 敞口 |
| --- | --- | --- |
| `SPOT_FIRST` | `FAILED / NO_FILL`，不提交合约单，循环停止 | 无 |
| `CONCURRENT`，合约已成交 | 按合约成交均价补一张等量现货 GTC，进入 `WAITING_HEDGE` | 有，直到 GTC 成交 |

第二行是本方案的主要代价：原来市价单通常会立即买到现货，现在行情快速上涨时可能要等待。`r` 越大越不容易零成交，但最高买价也越高。

### 4.6 历史数据

- 已落库的 `market + quoteBudget` 订单、没有预算的更早订单及其报价币快照继续按原规则读取、查回和展示。
- 两种表示不得混用：FOK 请求只接收基础币快照，旧报价币请求只接收报价币快照。
- 新建订单计划只接受 FOK 形式，网关也拒绝提交旧形式；提交旧预算单的代码已删除，只保留读取和查回。重启恢复仍只查询，不重发旧订单，也不把旧订单改写为新形式。

## 5. 缺陷 B：以交易所真实步长为准

已删除 `authorizeGtc` 的 `wholeContracts` 条件，合约残差与现货一样，只需满足：

- 是 `amountStep × contractSize` 的精确整数倍；
- 满足最小和最大数量、最小和最大名义金额；
- 限价对齐 `priceStep`。

已在隔离副本试删该条件：2.2 节 `contractSize=1` 的 6 个场景中，原先失败的 4 个变为 `HEDGED`，原先成功的 2 个不变；`tests/strategy` 加两份相关验收测试共 529 项，只有 `hedge-reconciliation.test.ts` 的 “not a whole contract” 用例失败。该用例固化了旧规则，实现时已按真实步长改写。

提交边界 `prepareCreateOrder` 仍会核对换算和格式化后的数量是否精确相等。不符合真实步长的残差继续写 `HEDGE_RESIDUAL_NOT_TRADABLE`，仍然禁止舍入。

## 6. 缺陷 C：识别明确拒单

### 6.1 判定规则

每家交易所的 profile 提供只读判定，输入为异常和本次请求。同时满足以下条件才算明确拒单：

1. 能从异常消息中取出完整的交易所 JSON 响应。CCXT 的消息格式为 `<交易所 ID> <响应正文>`；不读取共享的 `last_http_response`，避免并发请求串用证据。
2. 错误码在下方白名单内。
3. OKX 还要求 `data` 恰有一项、`clOrdId` 等于本次 client order ID，且 `ordId` 为空，并以 `sCode` 判定。Bitget 的错误响应不带 clientOid，只能以本次调用抛出的异常关联，并要求 `data` 为空。

| 交易所 | 白名单 |
| --- | --- |
| OKX `sCode` | 51005（超过最大下单量）、51006（超出限价范围）、51008（余额不足）、51020（低于最小下单量）、51121（不是步长整数倍）、51131（余额不足）、51137（超过最高买价）、51138（低于最低卖价） |
| Bitget `code` | 40754（余额不足）、40762（超过可开数量或余额）、43006（低于最小数量）、43007（超过最大数量）、43009（价格超限）、43010（低于最小金额）、43012（余额不足）、45110（低于最小金额）、45111（低于最小数量）、45112（超过最大数量） |

编号含义来自两家官方错误码文档；OKX 51008 取自官方响应示例和 CCXT 映射。重复 client ID、超时、限频、系统异常、鉴权错误、未知码及无法解析的响应一律保持“不确定”。白名单宁可遗漏：漏判只会维持现状，误判则可能让真实订单失去跟踪。

### 6.2 处理流程

1. 网关把明确拒单转换为 `NoOrderSubmittedError`，原因新增 `EXCHANGE_REJECTED`，`cause` 保留原异常。类说明同步改为“已证明交易所没有创建本订单”。
2. 协调器复用 `markDefinitelyNotSubmitted`，失败码使用现有 `ORDER_SUBMISSION_FAILED`。
3. 交易日志新增事件 `order_rejected_by_exchange`，带脱敏后的错误码和响应证据，与发送前失败的 `order_rejected_before_submit` 区分。
4. 对账仍按 client ID 查询一次。查不到才写终态；若反而查到订单，以远端订单为准，按既有规则落库并返回 pending。

不自动重发，不新增数据库失败码，不改 schema。

### 6.3 最终状态

| 场景 | 状态 |
| --- | --- |
| 首单被拒，没有任何成交 | `FAILED / ORDER_SUBMISSION_FAILED` |
| `CONCURRENT` 一腿成交、另一腿被拒 | `HEDGE_INCOMPLETE / INCONSISTENT_ORDER_STATE`，不自动补单 |
| `CONCURRENT` 一腿仍未终结、另一腿被拒 | 保持 `EXECUTING`，等未终结的一腿有结果 |
| GTC 补单被拒 | `HEDGE_INCOMPLETE / ORDER_SUBMISSION_FAILED` |

第二行沿用用户 2026-09-05 的决定。本修复让敞口及时可见，不会自动消除敞口。

### 6.4 已知限制

- 收到拒单后、落库前进程退出，任务仍会停在“不确定”。
- 升级前已经卡住的任务没有持久化拒单证据，不会自动终结，需要人工核对交易所订单。

## 7. 影响位置

| 位置 | 改动 |
| --- | --- |
| `src/domain/types.ts`、`src/logging/trade-events.ts` | FOK 类型；拒单事件 |
| `src/strategy/hedge-coordinator.ts` | `submitNew` 区分拒单原因 |
| `src/exchanges/ccxt-exchange-gateway.ts`、`exchange-gateway.ts`、`profiles/*` | 保护价准备、FOK 提交；拒单判定；删除旧预算单的准备和提交 |
| `src/domain/protected-spot-order.ts`（新增：保护价计算与 FOK 形式判定）、`src/config/spot-protection-config.ts`（新增）、`src/config/exchange-environment.ts`（模拟盘变量白名单）、`src/main.ts`、`.env.example`、`.env.demo.example` | 读取、校验、注入和说明保护幅度 |
| `src/strategy/preflight-service.ts` | Bitget 现货资金检查 |
| `src/strategy/hedge-reconciliation.ts` | 删除整数张条件 |
| `src/strategy/hedge-loop-evidence.ts`、`src/storage/sqlite-strategy-repository.ts`、`public/app.js` | `SPOT_MARKET` 同时接受新旧两种合法形式，并校验互斥 |
| `src/http/server.ts`、`public/hedges.js` | 展示 FOK 限价；旧预算展示保留。“确认未提交”改为“确认交易所未创建订单” |
| `src/demo-test/accounting.ts` | 按新请求核对提交数量和价格 |
| `tests/support/fake-exchange-gateway.ts` | `prepareOrder` 按 `priceStep` 生成 FOK 请求，`createOrder` 拒绝旧形式；旧订单由 `tests/support/legacy-quote-order.ts` 直接写入临时库。拒单改用真实 CCXT 适配器加模拟 HTTP 响应测试，见 `tests/support/offline-ccxt-exchange.ts` |
| `README.md`、`docs/usage/` | 保护幅度配置、下单方式、资金要求、零成交行为和新事件 |

## 8. 验收矩阵

全部使用 fake 网关、真实 CCXT 请求构造器与解析器（断网）、内存或临时 SQLite。先写失败用例再实现。

| 编号 | 场景 | 期望 |
| --- | --- | --- |
| A1 | Bitget 现货新首单 | 发出的请求为 FOK 限价，`size` 等于目标基础币数量，价格等于已落库的 `P` |
| A2 | FOK 全部成交，两种受影响模式 | `HEDGED`，两腿精确相等 |
| A3 | `SPOT_FIRST` FOK 零成交 | `FAILED / NO_FILL`，合约零提交 |
| A4 | `CONCURRENT` FOK 零成交、合约成交 | 只提交一张等量现货 GTC，进入 `WAITING_HEDGE` |
| A5 | 参考价缺失、非法，或 `P` 低于参考价 | 两腿零提交，错误含期望值和实际值 |
| A6 | `SPOT_FIRST`、`CONCURRENT` 余额低于 `数量 × ask × (1 + r)`，含 `ask` 高于、低于 `last` 和缺失 | `BALANCE_INSUFFICIENT` |
| A11 | `CONTRACT_FIRST` 余额等于 `数量 × last` | 预检通过，不要求保护幅度 |
| A7 | 保护幅度未设置、取 `0`、`1.25`、`5` | 依次使用 0.5%、0%、1.25%、5%；预检与保护价使用同一个值 |
| A8 | 保护幅度为空、负数、大于 5、超过两位小数、科学计数法或非数字 | 启动失败，返回 `CONFIG_FIELD_INVALID`，不访问交易所 |
| A9 | 模拟盘入口设置保护幅度 | 配置生效，不被变量白名单丢弃或拒绝 |
| A10 | 旧预算订单重启恢复、展示，以及新旧表示混用 | 旧订单正常恢复且不重发；混用被拒绝 |
| B1 | `contractSize=1`、步长 0.001，残差 0.01、0.006 | 授权等量合约 GTC，最终 `HEDGED` |
| B2 | `contractSize=0.01`、步长 0.01 张，残差 0.015 | 同上 |
| B3 | 残差不是真实步长的整数倍 | 仍为 `HEDGE_RESIDUAL_NOT_TRADABLE` |
| C1 | 白名单内每个错误码 | 得到第 6.3 节对应终态，订单只提交一次 |
| C2 | 重复 client ID、超时、限频、40015、未知码、畸形响应、`clOrdId` 不符 | 保持 pending，不写终态，不重发 |
| C3 | 判为拒单后按 client ID 查到订单 | 以远端订单为准，不写拒单终态 |
| C4 | 两腿并发，各自收到不同错误 | 证据不串用 |
| D1 | 串行循环使用 Bitget 现货与 Bitget 合约 | 多轮精确配平；任一轮失败即停止 |
| D2 | 完整测试和构建 | 全部通过 |

离线测试无法证明交易所的真实行为。上线前须由用户在模拟盘确认：Bitget FOK 零成交时返回可查询的已撤订单还是直接报错；FOK 的资金冻结方式；实际拒单响应是否符合第 6.1 节格式。若 Bitget 以错误码表示 FOK 未成交，任务会停在“不确定”；只把错误码加入白名单也不够，`CONCURRENT` 会写 `HEDGE_INCOMPLETE` 而不挂现货 GTC，需要另行按零成交处理并征得用户同意。同时确认 Bitget 现货接受 CCXT 发出的大写 `force=FOK`。

另有一项待观察：OKX 现货首单已按基础币计量，但若市价单部分成交，仍可能留下不足合约步长的零头。这时会如实进入 `HEDGE_RESIDUAL_NOT_TRADABLE`，本次不改变。

## 9. 决定与进度

| 缺陷 | 决定 | 来源 | 状态 |
| --- | --- | --- | --- |
| B | 取消整数张要求，按交易所真实步长判断 | 用户同意，2026-12-24 | 已实现 |
| C | 按第 6 节白名单识别拒单，其余保持不确定；单边被拒不自动补单 | 用户同意，2026-12-24 | 已实现 |
| A | Bitget 现货首单改为 FOK 限价，接受第 4.5 节的零成交行为 | 用户同意，2026-12-24 | 已实现 |
| A | 保护幅度由环境变量配置，默认 0.5%，范围 0% 到 5%。默认值和上限没有真实盘口数据支撑，可在模拟盘后调整 | 建议；用户 2026-12-24 询问是否可配置后，由代码常量改为此方案，同日同意 | 已实现 |

并发时一腿成交、另一腿被拒，仍不自动补 GTC，写 `HEDGE_INCOMPLETE / INCONSISTENT_ORDER_STATE`。这是用户 2026-09-05 的决定，本文沿用。

`docs/superpowers/` 下更早的规格是历史文档，不再更新；与本文已实现的部分冲突时，以本文为准。

# 整体审查六项问题修复设计

日期：2026-10-16

状态：已批准。用户于 2026-10-16 明确要求“直接实施”，授权按本设计编写计划并完成六项修复。实施与验证记录见同日计划。

## 1. 范围与依据

| 问题 | 已确认的失败及源码定位 | 修复目标 |
| --- | --- | --- |
| F1 | `CcxtExchangeGateway.normalizeOrder` 把 Bitget 现货市价买单的 CCXT `amount` 当作委托基础币数量；实际该值来自 `baseVolume`。`remoteEvidenceMismatch`、`validatedSnapshot` 随后拒绝实际成交与目标数量不同的订单 | 区分基础币目标、报价币委托预算和实际基础币成交，恢复顺序及并发对冲 |
| F2 | `SqliteStrategyRepository.claimForExecution`、`markDefinitelyNotSubmitted`、`transition`、`attachSnapshotInsideTransaction` 直接写系统时间；回拨后可写入 `updated_at < created_at`，回读及恢复失败 | 执行和恢复写入不因本机时钟回拨破坏记录 |
| F3 | HTTP `isCredentialKey` 与 `error-evidence.ts` 的敏感键集合不一致，`token/access_token/privateKey/seed/passwd` 可进入请求日志 | 结构化正文、query 与错误证据采用一致的敏感键规则 |
| F4 | `BitgetProfile.fetchAccountSettings` 优先相信 unified marginMode；CCXT 把未知 raw mode 默认成 isolated | 未知、缺失或冲突的原始保证金模式不能通过账户检查 |
| F5 | OKX `flatCrossSettings` 未把原始行的 mode、side、lever 绑定，混合 isolated short 与 cross long 可被接受 | 空头杠杆只能来自本市场、cross 模式下的有效原始证据 |
| F6 | `fundingResponseRecords` 忽略额外根字段，带分页或截断标记的空页被当作完整响应 | 响应结构变化不能形成完整发现或同步完成证明 |

F1、F2 已用内存数据库和 fake transport 复现；F3 已用 HTTP inject 与合成敏感值复现。F4—F6 是异常或变更响应的保护缺口，不表示真实交易所当前必然返回这些数据。

适用的既有设计：

- `2026-07-26-cross-exchange-spot-perpetual-hedge-opening-design.md`：Bitget 提交前按最新 ask/last 换算预算，实际成交基础币数量是对冲依据。
- `2026-09-05-complete-hedge-reconciliation-design.md` 及 `2026-09-05-hedge-reconciliation-module-design.md`：完整对账是终态和 GTC 授权的唯一入口；不确定提交只查询，不重发。
- `2026-10-02-ordered-preflight-confirmation-and-precise-errors-design.md`：账户首错顺序和确认事务语义。
- `2026-10-05-fail-fast-with-evidence-design.md`：敏感信息保护与实际失败证据。
- `2026-10-14-okx-flat-cross-design.md`：无有效空头时读取 cross 杠杆，不修改账户设置。
- `2026-09-06-funding-rate-history-sync-design.md`：响应结构变化 fail-closed，非法页不是结束证明。

本文仅细化上述六项范围：按基础币委托的数量守恒不适用于报价币预算订单；GTC 数量由已对账残差约束，不能一律受预检数量上限约束。其余状态、角色、手续费处理、一次 GTC 限制和恢复所有权保持既有合同。相应历史文档在实现时增加范围指引，不改写历史决定。

## 2. 技术栈

全部沿用既有技术栈，已由现有设计确定，无新增选型待确认：

| 技术 | 用途与版本要求 |
| --- | --- |
| Node.js / TypeScript | 沿用项目 Node >=20 和锁文件中的 TypeScript；本机验证使用已安装的 Node 20.19.4，与 better-sqlite3 ABI 匹配 |
| CCXT 4.5.68 | 保持固定版本，用真实本地 parser/request builder 验证字段语义；测试拦截全部 transport |
| decimal.js | 精确预算计算、金额与数量比较，不经过 JS Number 中转 |
| better-sqlite3 | 沿用存储和事务；验证仅用临时或内存库 |
| Fastify / Pino / 原生前端 | 沿用现有 HTTP、日志、状态投影和 UI 校验 |
| node:test | 先建立能复现缺陷的回归测试，再改实现 |

## 3. 方案比较

| 方案 | 完整性 | 业务复杂度 | 实现复杂度与取舍 |
| --- | --- | --- | --- |
| 仅跳过 Bitget 的 amount equality，其他问题逐点修补 | 不完整；仍存在存储/UI 上限和数量守恒错误，也无法核对真实预算 | 表面低，实际隐藏数量例外 | 改动少但削弱验证，不采用 |
| 明确报价币订单语义，同时局部修复另外五项（推荐） | 覆盖提交、落库、查回、恢复、GTC、HTTP/UI 及异常响应 | 保留策略状态和订单角色，只增加必要的报价币分支 | 扩展现有订单合同和准备步骤，无新服务或依赖 |
| 暂停 Bitget 现货市价买入 | 能阻止新触发，但不恢复已批准能力和既有待对账订单 | 需要新增交易所能力限制及操作流程 | 未完成用户要求，不采用 |

时钟问题选择执行期单调持久化时间，而不是全面拒绝回拨：后者会阻止已经发生的成交证据落库，拖延敞口恢复。确认阶段保持现有拒绝策略。

## 4. F1：Bitget 报价币预算订单

### 4.1 数量合同

`OrderRequest.baseQuantity` 始终保留本地基础币目标；新建 Bitget Classic spot market buy 另存 `quoteBudget`（USDT 的精确十进制字符串）。它是实际提交的预算，不能由成交后数量倒推。

`OrderSnapshot` 增加明确的报价币分支：

- 基础币分支保留现有字段、严格 identity equality、`filled + remaining = requested` 以及成交上限；旧快照无新标记时仍按原分支读取。
- 报价币分支显式标记 `quantityBasis: 'quote'`，保存 `requestedQuoteQuantity`、`filledQuoteQuantity` 和 `remainingQuoteQuantity`；币种由本项目市场合同固定为 USDT。
- 报价币分支的 `requestedBaseQuantity` 和 `remainingBaseQuantity` 为 `null`，因为远端没有委托或剩余基础币数量。`filledBaseQuantity` 仍为实际累计基础币成交。
- 报价币守恒为 `filledQuoteQuantity + remainingQuoteQuantity = requestedQuoteQuantity`，报价币累计成交不得超过预算。这里 remaining 表示尚未花费的预算，撤单或终态也可非零；它不表示还有活跃委托。
- 报价币分支仅允许 Bitget Classic spot market buy。任何 swap、limit、sell 或其他交易所携带该分支均拒绝。
- 已保存 quoteBudget 的新请求只能接收报价币快照，不能退回基础币分支绕过预算核对。实际基础币与报价币累计成交必须同时为零或同时为正；均价继续只来自实际成交证据，不能使用预算换算价。
- 累计成交、状态和交易所更新时间继续禁止回退；委托报价币金额一旦查明不得变化。基础币成交允许大于或小于本地预估目标，不能据此改写目标。

### 4.2 提交前确定并持久化预算

在现有 gateway 增加只读的订单准备能力，由协调器在保存新订单计划前调用：

1. 普通基础币订单保留原请求。
2. Bitget 现货市价买入沿用当前 ask、缺失时 last 的读取及价格量化规则；精确计算目标基础币数量乘以换算价，并经 CCXT `costToPrecision` 确定实际报价币预算。
3. 校验预算为有限正数并符合报价币名义金额限制，保存已量化预算。不得为满足最小金额自行提高预算；量化后不符合限制则阻止本批提交。
4. `CONCURRENT` 先完成两份请求准备，再按既有事务一次保存两个计划；准备失败不保存半套计划，也不提交任一腿。顺序模式同样先准备后保存第一腿。
5. gateway 提交时使用已保存预算，禁止重新取价计算另一个预算。通过 CCXT 的显式报价币 amount 分支（`createMarketBuyOrderRequiresPrice: false`）提交精确字符串；用真实 request builder 证明发出的 `size` 与持久化预算相等。
6. 新计划缺失预算时不得提交 Bitget 现货市价买单。若预算、精度或请求校验失败，保持失败发生在 createOrder 之前；不影响已存在订单的查询恢复。

准备只增加必要的报价币信息，不增加状态或通用执行框架。计划持久化后仍沿用“不确定是否发送时只查回、不重新提交”的规则。

### 4.3 查回与证据

适配器从锁定版本的 Bitget Classic 原始订单字段读取：`size` 是委托预算，`baseVolume` 是基础币累计成交，`quoteVolume` 是报价币累计成交。消费前校验原始市场、订单标识、type、side、状态和数量；使用原始十进制字符串保留精度，不能把 CCXT `amount = baseVolume` 当委托基础币量。

新订单必须比较远端 `size` 与本地已存 `quoteBudget`。金额缺失、非法、预算不匹配或身份冲突均保持 pending，不授权 GTC 或进入终态，错误指明字段及 expected/actual。完整快照必须有可核实的累计成交和原始 `uTime` 更新时间，不以本机时间补造远端证据；仅更新时间增加的报价币快照也须保存，防止之后接受已过时的终态。仅含订单 ID 的提交回执不能成为成交证据。创建回执仍只用于提交事件，后续独立查询才能对账。

为使上述边界可执行，`ExchangeGateway.createOrder` 改为返回 `OrderSubmissionReceipt`，只包含已经验证的订单标识及所属市场/方向身份；协调器的提交成功事件消费该回执，不把它传入快照存储。响应中已有的可核验身份或委托字段仍检测冲突，缺失累计成交不能用 0 补造。`fetchOrder/findOrderByClientId` 才返回可对账 `OrderSnapshot`。fake gateway、事件投影及所有调用方同步适配；不在 createOrder 内隐式查单，以免把后续查询失败混成提交结果。

快照相等、事件回放、并发版本校验与去重均包含新金额字段。未知预算不能伪造为目标数量乘以事后价格。

### 4.4 历史记录兼容与恢复

不重置或直接改写数据库。现有表通过 request/snapshot JSON 承载新增信息，旧合法基础币记录和事件继续可读。

2026-10-17 再审修订：更新旧快照时，CAS 必须比较本次事务读取的原始 `snapshot_json`，不能用归一化后的对象重新序列化构造期望值；字段顺序或空白差异不表示并发更新。历史事件保留原始字节，真正的快照或版本冲突仍回滚本次事件与订单更新。对应修复与回归见 [再审修复计划](../plans/2026-10-17-review-regressions.md)。

对于历史 Bitget spot market buy，其 request 没有 `quoteBudget`：

- 恢复仅查询，不准备预算、不重新提交；以固定 client/exchange order ID 及原始市场、type、side 绑定历史订单。
- 第一次查回完整的原始 `size/baseVolume/quoteVolume` 后，可保存报价币快照；预算来源明确为远端证据，本地预估目标不变。旧请求没有预算时不得声称已完成本地预算一致性比较。
- 若已有旧基础币快照，仍须验证身份一致、状态合法、成交不减少、交易所时间不回退；允许这一次从旧表示转换到报价币表示。其后禁止退回基础币表示，预算与后续快照必须相等。
- 事件历史按各自原有表示回放；不能把新查到的预算回填为旧事件当时已经知道的数据。
- 原始预算证据缺失或与已有报价币快照冲突时，保持 pending 并报告具体证据缺口。

新建订单计划必须保存预算；只有读取既有记录时允许上述历史兼容分支。

### 4.5 实际对冲与展示

对账继续只按两腿实际基础币成交计算残差，GTC 本身仍是基础币定量订单。GTC 允许超过预检目标，但必须等于本次完整对账授权的实际残差，且符合目标市场的精度、最小/最大数量、名义金额和已有补单约束。存储、HTTP/UI 校验同步采用此条件，不能简单移除上限后允许任意大单。

GTC 计划事务必须重读该策略的持久化市场订单和完整终态成交证据；沿用既有 `DEFINITELY_NOT_SUBMITTED` 且无快照记录作为零成交证明。确认角色集合合法、没有既有 GTC，独立计算残差并要求方向与 GTC role 一致、`request.baseQuantity` 精确等于该残差；不能只相信调用方传入的授权对象。普通市价计划仍按预检目标校验。回读 GTC 记录及 HTTP/UI 校验时，同样以其前置市场腿事实核对数量；已有 GTC 的成交不能反过来改变原始授权数量。

2026-10-17 再审修订：沿用既有对账第 8.3 节，只要求提供参考价的市场残差大侧具有正均价；小侧正成交但缺均价不阻断合法 GTC。存储计划、历史回读和 UI 必须一致，大侧缺均价仍拒绝。UI 的策略失败码合同须包含既有 `HEDGE_RESIDUAL_NOT_TRADABLE`，并在加载和刷新时保留实际敞口展示及禁用确认。

独立复核补充：沿用对账第 7.3 节，GTC 为 `closed`，或 `canceled` 但已完全成交时，UI 均可接受 `HEDGED`；必须同时满足成交等于请求、剩余为零及两腿正成交相等。未完全成交的 canceled GTC 仍为 `HEDGE_INCOMPLETE / HEDGE_ORDER_CANCELED`，不得放宽为成功。

市场证明是必要条件，不替代既有策略状态约束。UI 仅在失败诊断状态允许 `rejected` 或确认未提交的市场腿参与 GTC 残差核验；非失败状态的既有 GTC 仍要求市场腿为 `closed/canceled`。`HEDGED` 声明不得由已拒绝或确认未提交的市场腿通过，即使表面成交量相等。

例：本地目标 `0.01 BTC`、预算 `600 USDT`，实际买到 `0.012 BTC`。若合约步长为 `0.001 BTC`，SPOT_FIRST 授权 `0.012 BTC` 的合约 GTC；CONCURRENT 合约已成交 `0.01 BTC` 时，仅授权差额 `0.002 BTC`。残差不满足交易规则时，沿用 `HEDGE_RESIDUAL_NOT_TRADABLE`，不得舍去敞口或虚报完成。

HTTP、UI、订单日志分别表达目标基础币数量、提交预算、实际成交；未知的基础币剩余量不能显示为 0。普通订单 JSON 形状和校验维持兼容；仅对已确认未提交的订单公开可选 `submissionDisposition: DEFINITELY_NOT_SUBMITTED`，并要求其无快照、无交易所 ID 且为 planned，供 UI 独立验证市场腿的零成交证明。状态页仍只读数据库，不触发交易所查询。

## 5. F2：执行期时间回拨

- `claimForExecution`、`markDefinitelyNotSubmitted`、`transition` 和快照 attachment 使用 `max(本次 clock, 当前记录 updatedAt)`；校验和写入必须原子完成，不能先读后无条件覆盖并发更新。
- 按真实时间比较；当前 ISO 校验支持扩展年份，不能未经约束就用字符串词典序冒充时间顺序。无效 clock 在写入前失败。
- 快照 attachment 在既有事务内算出持久化时间，同一值用于事件 `recorded_at` 与订单 `updated_at`；CAS 包含所读取的版本，冲突回滚事件和更新。
- 交易所快照 `updatedAt` 保持原值及现有回退拒绝，不用本机时钟修饰外部证据。
- `createPending` 和新订单继续各取一个时钟样本，同时作为该行 createdAt/updatedAt；不新增跨订单时间排序限制，拓扑仍按已有持久化插入顺序。
- `writeConfirmation` 保留现有回拨拒绝、回滚验证和 poisoning 行为。
- 本次预防新的损坏，不自动修复已经损坏的历史行，不绕过读校验或静默跳过坏策略；也不访问真实业务库。既有坏行的定向数据修复不在此次代码变更中。

## 6. F3：共享敏感键判断

在现有错误证据模块提供共享敏感键 predicate，HTTP 的结构化 body 和解码后的 query key、错误证据的 JSON/query 脱敏共同使用。覆盖现有所有敏感键以及 `token/access_token/privateKey/seed/passwd`，保留大小写和下划线/连字符归一化的既有保护，不能缩小 HTTP 已有匹配范围。

保留配置敏感值替换、递归数组/对象、重复 query key、字段不可读处理和 HTTP 日志大小限制。非敏感业务字段、method/path 仍可诊断。测试仅使用明确合成值，不能读取真实凭证。

## 7. F4、F5：账户原始证据绑定

始终保持 `positionMode → marginMode → leverage` 首错顺序；失败后不读取后续字段或进入价格、余额、提交步骤。使用安全 own-data-property 读取，不执行未知 getter 或 Proxy。

Bitget：

- 持仓模式通过后，raw `info.marginMode` 仅接受 `crossed` 或 `isolated`，必须与 unified `cross` 或 `isolated` 对应一致；缺失、未知或冲突返回 unknown。
- cross 杠杆取 raw `crossedMarginLeverage`，isolated 空头杠杆取 raw `isolatedShortLever`；必须为有限正数，且与 unified `shortLeverage` 按十进制数值相等。
- 长仓杠杆和非当前模式字段不能代替所需证据；允许无关额外字段。

OKX 无有效空头的 flat-cross 分支：

- 保留按本轮捕获 market ID 检查全部 raw `instId` 的规则；随后每一行 `mgnMode` 必须为 cross，unified mode 也必须为 cross。
- 杠杆阶段逐行绑定 `posSide` 与 `lever`：short、net 和锁定 parser 支持的显式空字符串是空头杠杆候选；long 不贡献空头杠杆；缺失、null 或未知 side 拒绝。
- 至少有一个空头候选；每个候选的杠杆必须是有限正数，多个候选必须一致，并与 unified shortLeverage 相等。混合保证金模式不论行顺序均拒绝。
- 保留有效空头持仓分支、账户漂移保护和现有具体错误分类，不调用任何账户设置 API。

## 8. F6：资金费率根结构封闭校验

四个 endpoint 的根键集合精确如下，顺序不影响合法性：

| 交易所 / endpoint | 必需且仅允许的根字段 |
| --- | --- |
| Bitget contracts、history-fund-rate | `code,msg,requestTime,data` |
| OKX instruments、funding-rate-history | `code,msg,data` |

延续现有字段类型、成功码及页大小校验；requestTime 在 Bitget 必需，在 OKX 不允许。任何额外根字段，包括 `hasMore: false`、`nextPageNo`、`nextCursor`、`truncated` 或未知 metadata，均视为合同变化而拒绝。用 own keys 检查覆盖非 enumerable 字段，不对单条市场/费率记录增加无关的 exact-key 限制。

已知字段非法仍报告其具体字段；未知根字段错误列出 endpoint、预期和实际 key 集合，不记录完整 payload。

发现失败不得调用 `applyCompleteDiscovery`。历史解析失败沿用 `SOURCE_RESPONSE_INVALID`，不能提交该页、checkpoint、穷尽证明、CAUGHT_UP 或 incremental IDLE。已成功提交的更早页面及已有 coverage proof 保持；结构错误不当作 NetworkError 自动重试。

## 9. 验收矩阵

| 范围 | 必须证明 |
| --- | --- |
| 报价币准备/提交 | 用真实 pinned CCXT request builder 证明保存的预算等于发出的 size；量化、缺价、零/非法预算、名义金额失败均零提交；并发准备失败不出现半套计划；仅 ID 回执不产生快照/成交字段，提交后查询失败仍只查询恢复 |
| 报价币快照 | 用真实 pinned parser 覆盖实际基础币成交大于、等于、小于目标，open 零成交、部分成交、closed/canceled、预算冲突、缺字段、金额超预算、身份冲突、成交/状态/时间回退 |
| 对账/恢复 | SPOT_FIRST 的 0.012 第二腿、CONCURRENT 的 0.002 差额、不可交易残差、历史无预算恢复、已有 GTC、重复轮询和重启均不重复下单；只在完整对账后授权或终态 |
| 存储/HTTP/UI/日志 | 新旧请求和快照往返、历史事件回放、分支限制、预算相等性、GTC 残差约束、未知基础币剩余量表达及实际敞口聚合一致；GTC 计划事务拒绝超残差、错误方向、缺市场证据、非终态证据和重复补单 |
| 时间 | 四条写入路径在 clock 早于 createdAt、早于较新的 updatedAt 时仍可读；事件和订单时间一致；CAS 失败零部分写入；多个策略仍可 listRecoverable；确认回拨继续拒绝；扩展年份按真实时间比较 |
| 脱敏 | Fastify inject 捕获 body/query 的上述五类合成值，含大小写、分隔符、URL 编码、重复键、嵌套数组；普通字段及已有配置值脱敏回归 |
| 账户 | 运行 pinned parseLeverage，覆盖合法 cross/isolated、raw 缺失/未知、raw/unified 冲突、混合行顺序、short/net/long、无候选和候选冲突；用不可读后续字段证明首错短路 |
| 资金费率 | 四个 endpoint 拒绝额外根键、合法 key 顺序可变；source + worker/task + 内存库证明发现和空历史页都不产生成功进度，错误为 SOURCE_RESPONSE_INVALID |

先为六项建立有意义的失败测试，确认失败原因与审查证据一致，再实现；必要的 fake gateway 必须模拟真实语义，不能让 stub 的 `amount = requested` 遮住 F1。

定向验证通过后执行完整 `PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test`，记录命令、退出状态与关键输出，再检查整个受影响路径。前次整体审查基线为 1717 tests passed；它不是本次修复成功的证据。

全程不读取真实 `.env`、credentials 或业务 SQLite，不调用任何真实交易所 API，包括公共接口。实现完成时同步必要的操作说明及当前设计引用，不增加依赖、环境配置或无关重构。

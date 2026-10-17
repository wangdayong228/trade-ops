# 整体代码审查修复与验证记录

日期：2026-10-16

后续记录：再次审查确认的三项回归已进入 [2026-10-17 修复记录](2026-10-17-review-regressions.md)。本文保留上一轮交付时的验证结果；当前结论以该后续记录为准。

依据：[已批准设计](../specs/2026-10-16-review-fixes-design.md)、[实施计划](../plans/2026-10-16-review-fixes.md)。范围为本次整体审查的六项问题，以及用户要求写入 AGENTS.md 的子代理模型规则。

## 修复结果与源码定位

| 问题 | 最终行为与主要符号 | 回归证据 |
| --- | --- | --- |
| F1：Bitget 报价币市价买入 | `CcxtExchangeGateway.prepareOrder/createOrder/normalizeQuoteOrder` 分开保存基础币目标、精确 USDT 预算与实际成交；创建回执只提供身份。`HedgeCoordinator.planInitialMarketOrders` 先准备再持久化，并发准备失败不保存半套计划。`validatedSnapshot`、`validateGtcMarketProof` 核对预算、累计成交和精确残差；恢复只查回，不重发。HTTP/UI/日志保留报价币分支和未知基础币剩余量。 | `tests/acceptance/quote-budget.test.ts` 使用 CCXT 4.5.68 本地真实 parser/request builder 和被拦截 transport：600 USDT 买到 0.012 BTC 时，顺序补 0.012、并发补 0.002；覆盖历史无预算恢复、冲突、不确定提交、残差不可交易及原始十进制精度。 |
| F2：本机时钟回拨 | `SqliteStrategyRepository.monotonicExecutionTimestamp` 在事务内写入本机 clock 与当前 updatedAt 中较晚的时间。认领、确认未提交、状态转换、快照 attachment 使用读取版本作 CAS；事件和订单共享同一时间。确认事务仍拒绝回拨。 | `tests/storage/sqlite-repository.test.ts` 覆盖早于创建时间、晚于创建但早于最近更新时间、扩展 ISO 年份、无效 clock、多个策略恢复及 CAS 冲突回滚。 |
| F3：敏感键泄漏 | `error-evidence.ts:isSensitiveKey` 被 HTTP body、已解码 query 及错误证据复用；保留大小写、分隔符、配置值替换、递归和日志大小限制。 | errors/HTTP 用合成值覆盖 token、access_token、privateKey、seed、passwd、重复及编码 query、嵌套数组/对象；普通字段仍保留。 |
| F4：Bitget 默认模式误判 | `BitgetProfile.fetchAccountSettings` 要求 raw marginMode 与 unified 一致，并绑定当前模式的 raw 空头杠杆；缺失、未知或冲突拒绝。 | `tests/exchanges/account-settings-regression.test.ts` 用 pinned parseLeverage 证明未知 raw mode 即使被归一化为 isolated 也不能通过；覆盖合法 cross/isolated 和杠杆冲突。 |
| F5：OKX flat-cross 杠杆来源 | `OkxProfile.flatCrossSettings` 先绑定全部 raw instId，再核对全部 raw/unified mode，最后只从合法 short/net/显式空 side 取一致杠杆。安全 own-data-property 读取维持首错短路。 | 同上及 gateway 测试覆盖混合模式的两种顺序、其他市场、long 无候选、多个候选冲突及不可读后续字段。 |
| F6：资金费率响应结构漂移 | `funding-market-discovery.ts:exactFundingResponseRoot` 对四个 endpoint 验证精确根键，包括非 enumerable 键；保留已知字段及页大小首错。 | 两所 actual source + fake raw client + worker/task + 内存库验证：额外 cursor/分页/截断 metadata 不得写完整发现、该页、checkpoint、coverage 完成或 incremental 成功；不作为网络错误重试。 |

## 受影响路径复核

已按 `affected-path-review` 从入口检查到最终副作用，包含未改动的调用方和约束：

1. 新订单：确认后的执行入口 → 账户漂移保护 → 预算准备 → SQLite 计划 → CCXT 实际 request builder → 身份回执 → 独立查询 → 快照校验/不可变事件 → 完全对账 → 精确 GTC → 状态及 HTTP/UI/日志。逐层核对 `baseQuantity`、`quoteBudget`、三类 quote 数量、实际基础币成交、时间及身份，没有用预算反推成交，也没有把 null 基础币剩余量补成零。
2. 恢复：已有 client/exchange ID 查询 → 历史 base 表示向 quote 单向转换 → 预算、状态、成交与时间单调性 → 既有 GTC 残差证明 → 重复轮询不重发。GTC 自身成交不改变原始市场腿授权残差。
3. 持久化：四个执行写入口 → 事务内读取 → 按真实时间取较大值 → CAS → 事件/订单原子落库 → listRecoverable。既有确认回拨拒绝和坏行拒绝保持。
4. 账户：持仓模式 → 市场身份/保证金模式 → 当前方向杠杆 → 预检/执行保护；前置失败不读取后续 getter，也不调用账户修改 API。
5. 脱敏：请求结构化正文/解码 query → 共享敏感键规则 → 配置值替换/大小限制 → 完成日志；错误证据 JSON/query 使用同一 predicate。
6. 资金费率：原始响应 → 字段及根结构 → 发现或历史解析 → worker/task 异常分类 → SQLite 提交/完成边界。结构错误在成功写入前阻断。

复核中确认并修复的额外边界：

- 报价币快照仅交易所时间增加也必须保存，防止之后接受过时终态。失败回归见 `/tmp/trade-ops-quote-timestamp-red.log`。
- GTC 的数量和前置证据须在所有状态校验；失败态仅可展示有证据的诊断拓扑。成功/等待态继续拒绝 rejected 或确认未提交的前腿；八类 DOM 回归先复现错误放行，再验证修复。
- 当部分成交极小时，预算减法须包含两操作数的完整指数跨度。原结果丢失第 40 位之后的尾数；新回归验证精确剩余预算及存储事件回放。红灯日志 `/tmp/trade-ops-quote-scale-red.log`，修复后 quote/gateway 定向组 383 passed。

最终复核未遗留已确认且未处理的本范围问题。

## 验证证据

工作目录：`.worktrees/review-fixes`，Node.js 20.19.4。

| 命令 | 退出状态 | 关键输出 |
| --- | --- | --- |
| `PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test` | 0 | 构建成功；tests 1861、pass 1861、fail 0、skipped 0。完整日志 `/tmp/trade-ops-review-tests-final.log`。 |
| `git diff --check` | 0 | 无输出。 |

其他定向证据：storage 174 passed；strategy coordinator/reconciliation 204 passed；HTTP/UI 356 passed。最终全量结果覆盖这些文件及其他现有测试，优先于实施中途的旧日志。基线为 1717 tests，本次增加 144。

没有新增依赖、环境配置或数据库 schema 版本。验证仅用合成环境值、fake gateway、拦截 transport、临时/内存 SQLite；未读取真实 `.env`、凭证或业务库，未调用真实交易所 API。

## 模型规则

AGENTS.md 要求创建子代理时显式指定当前主模型，并核验实际会话模型；禁止自行切换或降级。不能显式指定或实际不一致时停止子代理，由主代理接手。规则不写死型号。

已停止模型不一致的旧子代理；后续 strategy_finish、ui_finish 显式指定 `gpt-6.1-sol`，并由实际会话记录核验一致。不把省略 model 参数视为继承保证；底层默认路由为何使用旧模型没有已核实结论。

## 一致性检查清单

- ✅ 会话：仍为六项审查修复，沿用用户“直接实施”的授权，没有重新引入被拒绝的简化或新增审批；模型规则按用户要求落盘。
- ✅ 文档内部：本次 spec、plan 与操作说明中的目标、预算、成交、残差和恢复含义一致。
- ✅ 跨文件：实现与计划逐项对应；接口变更同步 CCXT、fake、协调器、日志及所有调用方；HTTP 与实际 DOM 合同有集成验证。未创建 PR，本文描述与最终差异一致。
- ✅ 配置：无新增配置项或默认值；无新增依赖，现有环境模板无需变更。
- ✅ 文档：操作员说明与实际预算准备、只查询恢复及失败处理一致；七份相关历史 spec 增加明确适用性指引；README 的启动/测试合同不变。

结论：一致性核对通过。

## 交付

50 个源文件、测试与文档已同步回原工作区，并逐个 SHA-256 核对。同步前确认两个 checkout 基于同一 HEAD，原工作区仅有已知的四份任务文档修改；原有 AGENTS/code-rules 编辑保持，旧版本任务文档另存于 `/tmp/trade-ops-review-original-docs-backup`。

同步清单为 `/tmp/trade-ops-review-sync-manifest.json`。未复制 node_modules、dist、数据库、环境文件或 Git 元数据；未提交或推送，保留实施工作树用于复查。

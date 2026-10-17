# 整体审查六项修复实施计划

> 执行约定：按 `executing-plans` 逐项实施，独立任务按 `dispatching-parallel-agents` 并行；每项先记录失败回归，再改实现、验证及复核。用户已明确要求直接实施，无需再次询问执行方式。

**目标：** 完成 [已批准设计](../specs/2026-10-16-review-fixes-design.md) 的 F1—F6，保留既有交易保护。

**架构：** 沿用 gateway、协调器、对账模块和 SQLite 事务。仅增加报价币数量分支及提交回执合同；其余问题在既有模块局部修复。

**技术栈：** 现有 Node.js、TypeScript、CCXT 4.5.68、decimal.js、better-sqlite3、Fastify/Pino、node:test，无新增依赖。

## 全局约束

- 不读取真实 credentials、`.env` 或业务 SQLite；不调用真实交易所 API，包括 public endpoints。
- 所有测试使用 fake gateway、拦截的本地 CCXT transport、合成值和内存/临时库。
- 对账未完成不得进入终态或授权 GTC；不确定提交只查询，不重发。
- 保持 `positionMode → marginMode → leverage` 首错和确认回拨拒绝规则。
- 验证使用 `PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH`。
- 保留已有 AGENTS.md 与 code-rules.md 修改。实现位于 `.worktrees/review-fixes`，分支 `codex/review-fixes-20261016`。

## Task 1：账户原始证据（F4、F5）

文件：`src/exchanges/profiles/{bitget,okx}-profile.ts`、必要的 `src/exchanges/exchange-profile.ts`、`tests/exchanges/ccxt-gateway.test.ts` 或新增独立账户回归文件。

- [x] 用锁定 CCXT parser 建立未知 Bitget raw mode、混合 OKX mode/side/lever 的失败测试，记录预期失败。
- [x] 按设计第 7 节绑定 raw 与 unified mode/杠杆，保留首错和安全读取。
- [x] 运行账户定向测试，检查合法 cross/isolated、raw 缺失/冲突、候选冲突及 getter 短路。
- [x] 复核改动范围、错误证据和零账户修改调用。

## Task 2：资金费率 envelope（F6）

文件：`src/funding-rates/funding-market-discovery.ts`、两所 source，`tests/funding-rates/{funding-market-discovery,bitget-funding-rate-source,okx-funding-rate-source,funding-rate-market-sync,funding-rate-sync-service}.test.ts`。

- [x] 四个 endpoint 添加额外根键失败回归，含空 data、hasMore、cursor、非 enumerable 键及合法键重排。
- [x] 按设计第 8 节执行精确根集合校验，保留字段级证据和页面检查顺序。
- [x] 以 actual source + fake client + 内存库验证 discovery、coverage、incremental 不产生成功进度。
- [x] 运行资金费率定向测试并复核状态写入路径。

## Task 3：持久化时间（F2）

文件：`src/storage/sqlite-strategy-repository.ts`、`tests/storage/sqlite-repository.test.ts`、必要的 `tests/strategy/hedge-reconciliation.test.ts`。

- [x] 为四条写入路径添加回拨前/后及 CAS 原子性失败回归；包括扩展 ISO 年份。
- [x] 按设计第 5 节原子保存真实时间 max，attachment 的事件与订单共用时间，不改变 exchange snapshot 时间。
- [x] 验证 listRecoverable、再次恢复及确认回拨拒绝，坏行不静默跳过。
- [x] 运行存储/对账定向测试，交还 storage 文件供 Task 5 使用。

## Task 4：统一敏感键（F3）

文件：`src/errors/error-evidence.ts`、`src/http/server.ts`（只限脱敏区域）、`tests/errors/error-evidence.test.ts`、`tests/http/server.test.ts`（只限脱敏用例）。

- [x] Fastify inject 捕获五类合成敏感值在嵌套 body、重复及编码 query 中的泄漏失败回归。
- [x] 导出共享 predicate，保留原 HTTP 分隔符归一化及错误证据保护；替换两处独立判断。
- [x] 验证正常字段、配置值替换、大小限制和不可读字段行为。
- [x] 运行 errors/HTTP 定向测试并交还 server 文件供 Task 5 投影修改。

## Task 5：报价币订单完整路径（F1）

文件：`src/domain/types.ts`、`src/exchanges/{exchange-gateway,ccxt-exchange-gateway}.ts`、Bitget 提交配置、`src/strategy/{hedge-coordinator,hedge-reconciliation,hedge-reconciliation-evidence}.ts`、`src/storage/sqlite-strategy-repository.ts`、`src/logging/trade-events.ts`、`src/http/server.ts`、`public/app.js`、相关测试及 fake gateway。

- [x] 先以 pinned request builder/parser、内存库建立 600 USDT→0.012 BTC 的 SPOT_FIRST/CONCURRENT 回归；确认现有实现失败。
- [x] 增加 quoteBudget、报价币 snapshot 分支、OrderSubmissionReceipt 和只读 prepareOrder；同步 fake 和调用方，使回执不冒充成交。
- [x] 保存量化后的预算再提交；完整查询用 raw size/baseVolume/quoteVolume，验证身份、预算、数量守恒及单调性。
- [x] 存储及事件回放支持历史无预算记录的一次表示转换；后续预算不可改变，不重发历史单。
- [x] GTC 计划事务重读市场证据并精确验证残差方向/数量，无已有补单；普通市价目标上限保持。
- [x] 更新对账相等性、HTTP/UI/日志合同和展示，未知基础币剩余量不伪造为 0。
- [x] 覆盖预算量化/失败零提交、超量/少量/零成交、身份/预算冲突、重复恢复、既有 GTC 和不可交易残差。
- [x] 运行 gateway、storage、strategy、logging、HTTP/UI、acceptance 定向测试。

## Task 6：整体复核与交付

- [x] 更新相关历史设计范围指引及 `docs/usage/operator-guide.md` 的预算/实际成交说明。
- [x] 完整 `npm test` 退出 0；记录新测试总数及关键输出。
- [x] `git diff --check` 退出 0；执行受影响路径审查，修复确认的问题并运行覆盖检查。
- [x] 完成 `verification-before-completion`、文档/实现一致性核对和计划勾选。
- [x] 将已验证的源文件和文档同步回用户原工作区，保留其他本地修改；交付差异和验证证据，不自动提交或推送。

## 执行记录

- 基线：整体审查时 Node 20.19.4 下 `npm test` 退出 0，1717 tests passed。此次改动另做定向和完整验证。
- 计划自检：六项均有任务；Task 3/4 先交还共享文件，Task 5 再改相应数量合同；无新增技术或业务决策。

- 执行进展：F1 pinned parser/request builder、内存存储及日志回归已验证；报价币仅更新时间增加时必须保存的审查发现已先复现失败，再修复，专项与存储共 224 tests passed。既有无终态证据 GTC fixture 改为明确验证存储拒绝，未放宽生产保护。
- 模型规则：按用户要求为 AGENTS 增加动态继承约束：显式指定当前主模型并核验实际值；已停止模型不一致的旧子代理。后续 strategy_finish、ui_finish 显式指定 gpt-6.1-sol，实际会话记录核验一致。
- 最终全量：Node 20.19.4 下 `npm test` 退出 0，1861 tests passed、0 failed、0 skipped；比基线增加 144。`git diff --check` 在实施工作树和原工作区均退出 0。
- 最终受影响路径复核补齐了非失败态 GTC 的 rejected/确认未提交保护，以及极小部分成交的精确预算减法；新增回归先捕获失败，再验证修复。clock 追加四条写入口的部分回拨、无效时间和多策略恢复覆盖。
- 交付：50 个源文件、测试与文档已同步回原工作区并逐个 SHA-256 核对；原有 AGENTS/code-rules 编辑保持，未提交或推送。详细行为、命令和一致性清单见 [修复验证记录](../reports/2026-10-16-review-fixes.md)。

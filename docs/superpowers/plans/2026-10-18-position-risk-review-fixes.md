# 合并后持仓风险审查修复计划

> 执行方式：主代理按 `executing-plans` 内联实施；复核使用适用的审查技能。

目标：修复用户已确认的三个审查问题，保持已批准的[持仓风险设计](../specs/2026-10-17-position-risk-monitoring-design.md)及本期范围。用户在阅读审查和白话说明后明确要求“修复他们”，本计划落实该授权。

技术栈全部沿用：Node.js >=20、TypeScript、CCXT 4.5.68、better-sqlite3 12.x、node:test、现有 Fastify；不增加依赖、服务或数据库版本。全部测试使用 fake 来源、transport/sender、合成配置及临时/内存 SQLite，禁止真实交易所访问和真实环境/数据库读取。

## Task 1：有效指标独立新鲜度

文件：`src/monitoring/monitoring-records.ts`、`src/position-risk/position-risk-monitor.ts`、`src/storage/sqlite-position-risk-repository.ts`；测试统一放 `tests/acceptance/position-risk-merge-review-fixes.test.ts`。

沿用来源完整性的单调计龄，另外在同一 `SourceAge` 中携带成功解析响应的单调年龄；只有本轮真实完成、通过归一化并持久化成功的响应才能续期。指标自身有效性和账户身份依赖继续分别检查。部分字段无效保留来源覆盖故障，不能把有效指标一并标过期，也不能清除新鲜的合法无强平价或完整清单缺席结束样本的恢复计数；真实超时、身份冲突、停用、重启和30秒边界仍须拒绝当前可信判断。

- [x] 写入 fake Monitor→coverage tick→dispatcher 回归，先验证 ADL 缺失导致严重强平通知失信、持续有效样本被误标 STALE 的失败；补真实过期及账户依赖故障的反例；独立复核追加两种结束依据遇到同源完整性缺口的 RED/GREEN 回归及真正过期清计数反例。
- [x] 修复来源完整性与有效响应计龄的混用；运行本任务及既有新鲜度、模式冲突和数据缺口测试。

## Task 2：按结束依据核实通知

文件：`src/storage/sqlite-position-risk-repository.ts`、按需复用 `src/position-risk/risk-evaluator.ts` 的模式一致性判断；测试仍在上述 acceptance 文件。

`isAlertTrusted` 对活动报警继续要求当前有效指标；对已结束实例按 `endReason` 核实本进程新鲜观察。`POSITION_ABSENT` 要求当前完整持仓清单仍无该对象；`NO_ESTIMATED_LIQUIDATION` 要求 Bitget 当前合法 NOT_APPLICABLE 证据。两者均须账户身份一致、相关来源新鲜、监控已启用；历史结束状态本身不构成当前证明。禁止通过放宽所有恢复消息的可信度绕过这些检查。

- [x] 用真实归一化和连续两轮样本自然结束报警，先看到两种结束消息被改写为未知；补停用、重启未刷新、来源过期/失败及身份不一致的反例。
- [x] 修复可信度判断，验证 fake sender 收到明确的结束依据，且恢复消息始终不 @ 全员。

## Task 3：统一风险 API 的公开投影

文件：`src/http/position-risk-routes.ts`、`src/http/server.ts`；复用 `src/monitoring/hedge-monitoring-read-model.ts::publicMonitoringEvidence`，不另建字段过滤实现。

在只读路由成功响应边界递归应用现有公开投影，传入已有 secretProvider；覆盖 overview、详情通知和详情事件。内部持久 `repairTag` 必须保留，以便鉴权故障配置修复判断继续有效。

- [x] 用合成配置的真实 DingtalkClient＋fake fetch 产生鉴权拒绝，先观察 HTTP 返回内部指纹的失败断言；同时断言数据库仍保留指纹。
- [x] 接入现有公开投影，运行 HTTP、通知及配置修复回归。

## 收尾验证

命令统一使用 `PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH`。

- [x] `npm run build && node --test dist/tests/acceptance/position-risk-merge-review-fixes.test.js`：先 RED，修复后全部 GREEN；相关回归命令及证据记录在本次报告。
- [x] `npm test`：构建及完整回归退出0；检查 diff、文档链接、调用方和安全边界，完成审查及一致性清单。
- [x] 同步设计/使用说明及验证报告，核销全部复选项并按用户已授权方式本地交付，不 push 或部署。

核销：9项全部完成。修复提交 `dfc1056` 已本地合并 main；合并后 `npm test` 退出0，2453通过、0失败、0跳过。验证与独立复核见[本次报告](../reports/2026-10-18-position-risk-review-fixes.md)。

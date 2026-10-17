# 串行循环对冲合并 main 验收

日期：2026-10-17。用户明确授权“合并到 main”；不推送。

整合来源：循环分支 `b53e600` 与目标 main `4fa7ef9`。循环分支七个 Task 的实现与原始 2173 项验收见[功能验收报告](2026-10-17-serial-hedge-loop-verification.md)。本文记录随后发生的合并整合，不改写历史测试结果。

## 整合行为

- `SqliteStrategyRepository::prepareStrategySchema` 最终使用 schema v5，同时容纳循环两表和监控四表。空库及合法 v1/v2/v3 原子升级；`migrateV4ToV5Schema` 严格区分监控版、循环版 v4。损坏、部分混合的旧结构拒绝迁移，最终校验失败回滚整个事务。重开 v5 仅校验，不重写历史。
- `main::composeService` 保留原监控和通知接线、循环路由及原有单次流程。`HedgeLoopService::confirm` / `confirmBatch` 的共享复检使用既有 `CONFIRMATION_RECHECK` 观测；观测失败不授予交易重试。
- `main::closeResources` 在第一次 await 前同步关闭循环认领；监控、通知、资金同步、订单监控、循环、HTTP 后台工作均在数据库关闭前收尾。各清理步骤失败仍继续释放其他资源并汇总错误。
- 原完全对账、只查原单、不自动重发、终态不重开及每轮实际成交量累计的交易规则继续适用。未增加新的交易所协议、依赖或配置。

## 验证证据

所有命令均在整合 worktree 执行，使用 Node 20.19.4。测试仅使用 fake gateway、临时/内存 SQLite、合成环境和 HTTP inject；未读取真实 `.env`、凭证或业务数据库，未访问真实交易所或启动实际监听。

| 命令 | 退出状态与关键输出 |
| --- | --- |
| `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test`（合并前 main 基线） | exit 0；1991/1991，fail 0；日志 `/tmp/trade-ops-loop-integration-baseline.log` |
| 同上（首轮整合） | exit 1；2285 项，pass 2259/fail 26；25 项为版本预期或固定历史夹具，1 项为关停门禁时序回归；日志 `/tmp/trade-ops-loop-integration-first.log` |
| `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test dist/tests/storage/hedge-loop-monitoring-integration.test.js` | v5 实现前 RED：exit 1，pass 3/fail 5；实现后 GREEN 及独立复核：exit 0，8/8。覆盖 v3、两种 v4、最终阶段回滚、坏索引拒绝、历史事件原字节保留、重开无写入 |
| `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test --test-name-pattern='loop admission closes synchronously\|composed monitoring observes' dist/tests/main.test.js dist/tests/acceptance/hedge-loop.test.js` | 新增 4 项先 RED：exit 1，pass 0/fail 4；修复后独立复核 exit 0，pass 4/fail 0。监控与通知停止悬挂时门禁仍同步关闭；首轮、后续轮确认可观测，最终每轮完整性已验证且原订单 ID 唯一 |
| `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test`（最终整合源码） | exit 0；tests 2289/pass 2289/fail 0/cancelled 0/skipped 0/todo 0；TypeScript 构建通过；日志 `/tmp/trade-ops-loop-integration-final.log` |

第二轮全套的两项失败来自 `tests/storage/sqlite-hedge-monitoring-repository.test.ts::PINNED_V3_SCHEMA` 缺少历史索引/触发器；补齐固定历史结构后全套通过，没有放宽生产校验。已有 v1/v2 整链回滚及资金数据保留测试也全部通过。

## 合并审查

按 `requesting-code-review` 和 `affected-path-review` 独立审查受影响的迁移、父子恢复、确认观测、main/server/order-monitor 接线及关停路径。审查代理显式指定并核验为 `gpt-6.1-sol/xhigh`，只读检查，无生产缺陷遗留。

除上述命令，审查者运行 Node20 `node --input-type=module` 内联迁移探针，exit 0：循环种子为已确认且未下单的父任务与 EXECUTING 子任务；监控种子来自 fake 执行并包含订单和事件。逐表比较循环关联、策略/订单/事件原始 JSON、监控快照、2 条报警及 2 条 outbox，迁移前后完全相等；这属于独立迁移探针，不冒充真实交易或进程崩溃测试。

## 一致性核对

| 维度 | 结果 |
| --- | --- |
| 会话 | ✅ 按用户后续授权合并；保留 worktree 实施与安全边界；未恢复被排除的循环并行、暂停、自动补救方案 |
| 文档内部 | ✅ spec/plan 的合并补充清楚区分原始 v4 与整合 v5；历史 2173 项与当前 2289 项不混淆；数量和状态含义一致 |
| 跨文档/代码 | ✅ 七个 Task 全部完成；合并范围与代码对应；循环和监控接口的调用方均接线；HTTP/UI 合同保持测试覆盖 |
| 配置 | ✅ 沿用 main 既有配置与模板；没有新增环境项；依赖和锁文件没有变化；不将 Node20 验证表述为 Node26 验证 |
| 操作说明 | ✅ README 与操作员手册统一为 v5 及两种合法 v4 来源；监控、循环恢复、备份及只读 API 说明与实现一致 |

主工作区的三个计划流程修订已包含在完成版计划中；其原文件和补丁另存于 `/tmp/trade-ops-main-plan-before-loop-merge.md` / `.patch`。七份未跟踪文档的 SHA-256 与合并前逐项一致。原循环 worktree 中未提交的编码规范修改保留，未强制清理。

## main 合并后验证

合并提交 `df8ae5b` 的两个父提交为 main `4fa7ef9` 和循环分支 `b53e600`，主工作区通过 `git merge --ff-only codex/integrate-serial-hedge-loop-20261017` 更新到该提交，exit 0。`git merge-base --is-ancestor` 核对两条来源均已纳入 main，exit 0。

在主工作区执行 `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test > /tmp/trade-ops-loop-main-final.log 2>&1`，exit 0；tests 2289/pass 2289/fail 0/cancelled 0/skipped 0/todo 0，构建通过。v1/v2 整链故障注入已补强至 v5 元数据实际写入后，仍完整回滚原 schema、策略/订单/事件和资金数据。

`git diff --cached --check` exit 0；50 项计划全部完成，新增勾选 0，剩余 0。记录本节后仅变更验收文档，复用上述源码验证，不重复交易测试。没有推送。

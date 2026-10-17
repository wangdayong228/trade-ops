# 再审回归修复与验证

日期：2026-10-17。

依据：[原已批准设计](../specs/2026-10-16-review-fixes-design.md)第 4.4、4.5 节、既有对账设计第 7.3、8.3 节及[实施计划](../plans/2026-10-17-review-regressions.md)。用户要求先提交已有修改再修复，基线提交为 `b815157`（`fix: address trade execution and validation review findings`）。本轮修复交付时单独保留为工作区差异；用户随后明确要求 `git commit`，本轮修复按要求独立提交。

## 行为与证据

| 问题 | 修复与源码符号 | 必须保留的保护 / 回归覆盖 |
| --- | --- | --- |
| 旧基础币快照不断 CAS 冲突 | `SqliteStrategyRepository.attachSnapshotInsideTransaction` 使用同一事务读取的原始 `snapshot_json` 作为 CAS 期望值，继续通过 `getOrder → orderFromRow` 验证记录 | 直接插入旧键序的 compact / 带空白 JSON；普通市场单及已有 GTC 更新、旧 base→quote、重开回放、重复更新 unchanged。历史事件字节不改；真正快照竞争及仅本地时间竞争仍回滚事件和订单更新。 |
| 小侧缺均价阻断合法 GTC | `validateGtcMarketProof` 与 `gtcMatchesMarketProof` 根据原始市场成交选择残差大侧，只要求该侧均价 | 两个方向的 `1 - 0.6 = 0.4`，覆盖新规划及历史 WAITING_HEDGE 恢复至 HEDGED；重复恢复无新市场单或重复 GTC。大侧缺均价仍拒绝新计划、损坏历史行和 UI；完整角色、终态、方向、精确残差和一次 GTC 规则保留。 |
| 不可交易残差状态无法显示 | 前端 `strategyFailureCodes` 接受既有 `HEDGE_RESIDUAL_NOT_TRADABLE` | 实际 `HedgeReconciliation → SQLite → HTTP 200 → UI 加载/刷新` 验证 1.0005 的不可交易残差；显示 HEDGE_INCOMPLETE 与未对冲数量，风险勾选后确认仍禁用，零下单。未知失败码的既有拒绝回归保留。 |
| canceled GTC 已全部成交，UI 仍拒绝 HEDGED | `isFullyFilledHedge` 接受 `closed/canceled`，仍要求精确成交等于请求、剩余为零；`orderExecutionMatchesStrategy` 继续核验两腿正成交相等 | 独立复核确认的基线既有偏差；两个补单方向 × 完全/部分成交，经实际对账、HTTP、UI 加载/刷新验证；部分成交保留 HEDGE_INCOMPLETE，伪造 HEDGED 被拒，确认禁用且零下单。 |

本轮没有新增公开接口、依赖、配置、状态、角色或 schema 版本；没有访问真实业务数据或修复真实数据库。

## TDD 与验证命令

下表除注明原工作区的验证外，均在 `.worktrees/review-fixes` 执行。`PATH` 中的 Node.js 为 20.19.4，匹配 better-sqlite3 ABI。每组测试之前的 `npm run build` 均退出 0。

| 阶段 / 命令 | 退出状态 | 关键输出与日志 |
| --- | --- | --- |
| 基线：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test` | 0 | 1861 passed、0 failed。`/tmp/trade-ops-rereview-fixes-baseline.log`。原工作区提交前同命令也退出 0，日志 `/tmp/trade-ops-baseline-commit-tests.log`。 |
| CAS 红灯：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test --test-name-pattern='advances historical\|legacy request and base events' dist/tests/storage/sqlite-repository.test.js dist/tests/acceptance/quote-budget.test.js` | 1 | 5 failed，均为 `OrderSnapshotWriteConflictError`。`/tmp/trade-ops-rereview-cas-red.log`。 |
| CAS 绿灯：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test dist/tests/storage/sqlite-repository.test.js dist/tests/acceptance/quote-budget.test.js` | 0 | 237 passed、0 failed。`/tmp/trade-ops-rereview-cas-green.log`。 |
| 均价红灯：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test --test-name-pattern='surplus price\|surplus and no smaller-side price' dist/tests/storage/sqlite-repository.test.js dist/tests/strategy/hedge-coordinator.test.js dist/tests/http/server.test.js` | 1 | 10 failed；存储报告小侧 `averagePrice=null`，历史恢复同样被拒，UI 有效状态被拒绝。`/tmp/trade-ops-rereview-average-red.log`。 |
| 均价绿灯：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test dist/tests/storage/sqlite-repository.test.js dist/tests/strategy/hedge-coordinator.test.js dist/tests/strategy/hedge-reconciliation.test.js dist/tests/http/server.test.js` | 0 | 731 passed、0 failed。`/tmp/trade-ops-rereview-average-green.log`。 |
| UI 红灯：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test --test-name-pattern='actual untradable residual failures' dist/tests/http/server.test.js` | 1 | 后端状态及实际敞口断言通过，UI 加载显示 `—`，无法接受 HEDGE_INCOMPLETE。`/tmp/trade-ops-rereview-ui-red.log`。 |
| UI 绿灯：同上命令 | 0 | 目标用例 passed；加载、刷新和禁用确认断言通过。`/tmp/trade-ops-rereview-ui-green.log`。 |
| canceled 红灯：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test --test-name-pattern='renders reconciled canceled GTC' dist/tests/http/server.test.js` | 1 | 两个完全成交场景的对账和 HTTP 断言通过，UI 显示 `—` 而非 HEDGED；两个部分成交场景通过。`/tmp/trade-ops-rereview-canceled-red.log`。 |
| canceled 绿灯：同上命令 | 0 | 4 passed、0 failed；包括部分成交拒绝伪造 HEDGED。`/tmp/trade-ops-rereview-canceled-green.log`。 |
| 完整验证：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test` | 0 | 1887 passed、0 failed、0 skipped，比基线新增 26。`/tmp/trade-ops-rereview-fixes-full.log`。 |
| 同步后原工作区：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test` | 0 | 1887 passed、0 failed、0 skipped。`/tmp/trade-ops-rereview-delivery-tests.log`。 |
| 用户要求提交前：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test` | 0 | 1887 passed、0 failed、0 skipped。`/tmp/trade-ops-rereview-commit-tests.log`。 |
| `git diff --check` | 0 | 无输出。 |

红灯命令中未命中名称的现有测试按 node:test 规则跳过；完整验证没有 skipped。初次 HTTP 测试因 fake 未配置价格量化而先返回 pending，补齐量化结果后重新确认了预期白名单失败。canceled 用例初次因 fake 属性名和成功结果形状的夹具错误失败，修正后重新确认了上述 UI 红灯；这些夹具问题没有改变生产校验。

## 复核与交付

独立 reviewer 按 `affected-path-review` 复核事务/CAS、事件回放、GTC 授权与恢复、监控、HTTP 序列化和 UI 加载/刷新。代理显式指定并核验实际模型为 `gpt-6.1-sol / xhigh`，与主代理会话一致。复核发现基线已有的 canceled 完全成交 UI 偏差，主代理补齐红绿回归并修复后，reviewer 复核新增差异，并用独立 Node 20.19.4 VM probe 验证两个方向的全成接受、部分成交及伪造成功拒绝，退出 0；未发现其他可行动问题。reviewer 的 `git diff --check` 退出 0；完整测试由主代理执行。

同步前确认原工作区 HEAD 为 `b815157` 且无未提交修改；逐一比较所有待覆盖文件与基线内容，并核对已有 SHA-256；新增文件确认不存在。同步本轮 10 个文件后逐一核对源文件与交付文件相等，清单为 `/tmp/trade-ops-rereview-sync-manifest.json`。没有复制环境、数据库、构建产物或 Git 元数据。原工作区完整测试及 `git diff --check` 均退出 0。交付时本轮修复保留为未提交差异，隔离工作树保留。后续提交只包含这 10 个修复相关文件，其他并行新增的监控设计文档保留原样。

## 一致性检查清单

- ✅ 会话：先提交旧改动、再修复，最后按用户明确要求提交本轮修复；顺序与 `b815157` 及后续修复一致。未恢复已否决方案；子代理使用经核验的同模型，符合用户约束。
- ✅ 文档内部：设计第 4.4/4.5 节、计划及本报告中的原始 JSON CAS、残差大侧均价、既有失败码和 canceled 完全成交条件一致；1861 为提交基线，1887 为最终结果。
- ✅ 跨文件：实现与计划全部任务及本报告相符；存储、对账、HTTP/UI 的关键字段和终态合同一致；`isFullyFilledHedge` 调用方已同步，无残留旧符号；本轮未创建 PR。
- ✅ 配置：未增加或修改配置项、依赖或 schema，无新增环境变量或模板同步要求；验证使用 Node 20.19.4 和合成数据。
- ✅ 文档与实现：公开 API 形状和命令保持兼容，设计补充及回归对应实际行为；历史报告明确指向本次后续记录，未把旧验证当成本轮结果。

结论：一致性检查通过。计划复核共 12 个复选框，已完成 12 个（本次收尾勾选 1 个），未完成 0 个。

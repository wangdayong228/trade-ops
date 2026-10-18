# 模拟盘接入离线验证报告

实施范围：用户批准计划 Tasks 1–7；worktree `.worktrees/demo-trading-integration`；基线 `cc6b788`。所有交易、风险及通知测试仅合成环境、fake gateway/transport 和临时/内存 SQLite。联网验收未执行。

## O01–O15 覆盖索引（执行中）

| ID | 文件与符号/测试名称 | 关键断言与复用/补充 |
| --- | --- | --- |
| O01 | `tests/acceptance/hedge-loop.test.ts` 三模式双角色循环；`tests/exchanges/ccxt-gateway.test.ts` quote/contract-size cases | 复用六组合、张数与预算；Task 5 交叉补测 |
| O02 | `tests/acceptance/hedge-integrity.test.ts`（Task 5） | 双向 1/0.6，原 0.4 GTC 累计 0.1 后仅观察；手算 1/0.7/0.3 |
| O03 | `tests/strategy/hedge-coordinator.test.ts`、`hedge-reconciliation.test.ts` | 原市价 open/unknown 不补；终态按实际成交 |
| O04 | `tests/acceptance/hedge-loop.test.ts` “remote acceptance with lost response…”；Task 5/6 | 独立账本受理后丢响应；原 ID 恢复 |
| O05 | 同文件 “remote success followed by local snapshot persistence failure…”、“rollback verification failure…”；Task 5/6 | attach/事务未知，不重发 |
| O06 | 同文件 “one HTTP authorization executes ten serial rounds and GET never advances…”；Task 5 | 重复确认、并发恢复、只读不推进 |
| O07 | `tests/strategy/hedge-coordinator.test.ts` GTC；Task 5 | 原 GTC 等待/部分/撤/拒，零替代 |
| O08 | `tests/strategy/hedge-reconciliation.test.ts`、`tests/domain/quantity-normalizer.test.ts`、`tests/acceptance/quote-budget.test.ts` | 零成交、精度、金额边界；毛成交忽略费用 |
| O09 | `tests/strategy/hedge-reconciliation.test.ts`、`hedge-coordinator.test.ts`、`tests/exchanges/ccxt-gateway.test.ts` | 身份、角色、累计倒退/矛盾、缺字段、过期报告 |
| O10 | `tests/strategy/confirmation-service.test.ts`、`tests/acceptance/hedge-loop.test.ts` drift cases | 提交前重核市场/模式/杠杆/余额，原单继续查回 |
| O11 | `tests/acceptance/hedge-loop.test.ts` “2.5 total…”、“counts legal quote-budget excess…”、“ten serial rounds…” | 实际量累计、尾轮、超额、十轮 ID 唯一 |
| O12 | 同文件 “failed parent diagnostic persistence…”、“child stops the loop…” | 父诊断失败不停止子恢复；终态不复活 |
| O13 | `tests/config/exchange-environment.test.ts`、`tests/storage/sqlite-runtime-binding.test.ts`、`tests/demo-main.test.ts`、`tests/exchanges/ccxt-environment.test.ts`、`tests/logging/logger.test.ts` | 环境/库/争用/最终头/秘密过滤；拒绝前零 transport/factory |
| O14 | `tests/acceptance/hedge-crash-recovery.test.ts`（Task 6） | 五个真实 SIGKILL 检查点；独立持久远端账本 |
| O15 | `tests/monitoring/*`、`tests/notifications/*`、`tests/position-risk/*`、`tests/http/*` | 复用 unknown/stale/通知失败与风险缺口；demo 强制禁外发 |

具体测试符号、命令和结果在收口时补齐；占位不代表已覆盖。

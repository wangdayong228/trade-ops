# 对冲监控设计静态核对

日期：2026-10-17

对象：[对冲监控设计](../specs/2026-10-17-hedge-monitoring-design.md)、相邻 decision trace 和[钉钉通知库比较](2026-10-17-dingtalk-library-comparison.md)。

当前范围：完整设计及六项集中选型已获用户批准，包含详细进行中状态、页面＋钉钉、C 加当前状态汇总。已编制[实施计划](../plans/2026-10-17-hedge-monitoring.md)，当前待执行确认，没有应用实现或功能测试结论。

本轮已用当前选择整体替换旧 UNKNOWN 永久暂停、后项无限阻塞及有限预算提案，不再将旧条款留作可执行的另一版本。退避数值及积压处理方向已记入 decision trace，细化的事务/摘要规则是与选择配套的当前设计。

## 需求与源码依据

以下源码事实沿用前轮只读核对；本轮未修改业务源码。

| 核对项 | 文件与符号、设计结论 |
| --- | --- |
| 进行中的详细状态 | spec §3.1—3.3：固定主状态、独立双腿/订单动作、当前对账笔数、GTC 成交/剩余及耗时；要求 await 前发布真实开始状态 |
| 现有页面 | `public/app.js::renderStatus/refreshStatus`、`public/index.html`：单任务手动刷新，已有实际成交、残差及订单 ID |
| 对账与终态 | `src/strategy/hedge-reconciliation.ts::HedgeReconciliation.run/pending/logConclusion/transition`：完全对账决定终态与补 GTC；observed_state 不是新查所证明 |
| 执行阻塞 | `HedgeCoordinator.warnSubmissionGuard/planAuthorizedGtc`、`OrderMonitor.recoverOnce`、`src/http/server.ts::buildServer` 的后台执行捕获：有日志，缺页面持久投影 |
| 历史证据 | `SqliteStrategyRepository.attachSnapshotInsideTransaction/listOrderEvents`：已有不可变订单快照事件，不重复保存整套快照 |
| 报警模块 | 前轮搜索及模块核对未发现独立报警存储、判定服务或外部发送器；已有 warning 不等于外部报警 |
| 现有确认入口 | `src/http/server.ts::buildServer` POST confirm、`ConfirmationService.confirm/readInitialRecord`：执行锁/状态检查不等于按 Idempotency-Key 持久重放；响应丢失只读原任务 |
| 脱敏缺口 | `logger.ts::CREDENTIAL_KEYS`、`error-evidence.ts::SENSITIVE_KEY`：新增 token、secret、sign 和带凭证 URL 必须扩展敏感值/键边界 |

既有已批准对账设计、review fixes 第 4 节和运行状态汇总设计约束仍适用；本设计拟替代范围在 spec §1 明确，不把未来方案自动当成已批准行为。

## 当前通知设计核对

| 关注点 | 当前规则与定位 |
| --- | --- |
| 长故障不放弃 | spec §9.4：10 秒、30 秒、1 分钟、2 分钟、5 分钟、15 分钟、30 分钟，之后每 30 分钟，无自动截止；抖动 0—20% |
| 不确定不伪装失败 | spec §9.3—9.4：UNKNOWN 保留可能已接收，按 C 重试，提示可能重复；无 webhook 幂等/查回承诺，不授权重发交易订单 |
| 当前状态优先 | spec §9.7：同一报警的积压首次/升级/恢复或已过时内容以新摘要关联替代；活动时写当前风险，已恢复时写历史异常与恢复依据；失联时只说最后已知状态 |
| 事实、身份与防重 | 原消息冻结不变；摘要新 ID、覆盖范围/报警修订防重；supersededBy 不改变原投递事实；原 UNKNOWN 不会因摘要接收变成 DELIVERED |
| 持久性 | 报警变化与入队同事务；摘要与替代关联同事务；发送意图/attempt 提交确认后才调用；每次真实尝试在监控事件中保留 |
| 退避连续 | 摘要、升级、恢复、重启不清零连续失败、积压起点与下次尝试；不靠新消息或持续提醒绕过冷却 |
| 在途竞争 | 单发送器、无抢占；SENDING 原项不取消或并发替代；保存本次证据后再发送当前摘要；迟到结果按原 attempt 归属且不能覆盖已接收事实 |
| 存储失败 | 无持久意图零发送；成功响应仍在内存时只保存该结果，不重发或发送替代摘要；崩溃丢证据才恢复 UNKNOWN |
| 永久错误 | 鉴权/签名/机器人配置或非法内容等明确错误等待修复；协议矛盾不猜测成功；不对这些故障做无限盲重试 |
| 限流 | 请求起点 ≥6.1 秒；429/410100 通道冷却 ≥10 分钟，更长有效 Retry-After 优先；有发送历史时重启先等待 60 秒并遵守余下冷却 |
| 页面与接口 | spec §3/6/7/8：当前待发与未知重试、最老积压、下次尝试、摘要覆盖及历史未知分别显示；历史替代项不算当前积压 |
| 长期容量 | 同一报警只留一个当前可派发摘要，其余历史保留；不跨报警吞并，不静默丢记录；容量故障按存储失败暂停领取 |

反复发送不保证每条原事件独立必达或恰好一次；摘要发送后原 UNKNOWN 仍是历史未知。业务恢复依据仍来自完整性检查，钉钉恢复或摘要成功不清除交易风险。整个进程停止或事件循环卡死需外部探活，同进程不能自证可报警。

## 公开协议及第三方库证据

前轮仅访问公开官方文档与 npm/GitHub；库行为实验仅用 fake HTTP、合成时间和合成密钥，无真实发送。

1. [官方消息接口](https://open.dingtalk.com/document/orgapp/custom-robots-send-group-messages)：POST、Markdown/@、20 条/分钟、超限 10 分钟、410100 和 -1；参数表与示例 errcode 类型不同，因此严格兼容 `0`/`"0"`。
2. [官方安全设置](https://open.dingtalk.com/document/orgapp/customize-robot-security-settings)：毫秒 timestamp、误差不超过 1 小时、UTF-8/HMAC-SHA256/Base64/一次 URL 编码。
3. [官方接入说明](https://open.dingtalk.com/document/group/custom-robot-access)：群 webhook 与消息配置；没有调用文档中的真实发送示例。
4. 库比较核查 6 个 npm 发布包与 SHA-512；官方 SDK 接口类型不符，社区包可靠性包装仍需自建，两个包有 fake 实验复现的异步结果/debug 密钥问题。详细固定版本、文件与符号见比较报告；这些不是完整漏洞审计或真实钉钉联调。

6.1 秒间隔、10 秒整体超时、持续提醒和 C 退避属于本地设计，不能归为官方要求。第 10 节新增故障矩阵仅规定将来如何验收，不能当成已经跑过的实现测试。

## 本轮验证命令与边界

| 命令 | 退出状态 | 关键输出 |
| --- | --- | --- |
| `python3 /Users/dayong/.agents/skills/superpowers-decision-trace/scripts/decision_trace.py read docs/superpowers/specs/2026-10-17-hedge-monitoring-design.md` | 0 | 六项明确决定，包含 C/当前状态汇总，以及完整设计/技术选型批准；本轮授权编写实施计划 |
| `python3 /tmp/trade-ops-hedge-monitoring-plan-check.py` | 0 | 五文档结构、链接、批准状态、六项决定、11 个任务及规格覆盖检查通过；spec 474 行、Plan 317 行 |
| `git diff --check` | 0 | 已跟踪文件无空白错误；五份新增文档另由上述检查覆盖 |

只核对设计材料，无应用 build/test、服务启动、真实配置/credentials/业务 SQLite 读取、交易所 API 或钉钉发送。未修改其他设计、用户规范变更或并行任务文件。计划中的测试命令及预期结果尚未执行，不能当作测试证据。

## Consistency Checklist

- ✅ 会话：详细进行中、双腿、对账、页面＋钉钉和 C 加配套汇总均保留，未重复询问已确认事项。
- ✅ 纵向：spec 的存储、UI/API、发送状态、退避、摘要、恢复及验收一致；第 11 节集中选型表与各章节一致，批准状态及来源已同步；UNKNOWN/替代/已接收含义不同。
- ✅ 横向：spec、trace、库比较、Plan 和本记录采用同一已批准策略；Plan 分 11 个有红灯/绿灯的任务，接口与规格覆盖已核对；无代码或 PR 变更。
- ✅ 配置：已批准三项钉钉配置及默认阈值在 Plan 中落实模板/组合职责，不声称已经覆盖运行环境；不读取真实配置。
- ✅ 文档：源码事实与拟新增行为分开；原确认入口和交易恢复边界不变；未把文档自检写成实现测试。

结论：设计批准与实施计划材料一致；完整规格已批准，Plan 已编制并待执行确认。

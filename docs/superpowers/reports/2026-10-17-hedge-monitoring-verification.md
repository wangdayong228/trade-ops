# 对冲监控实施与验证记录

日期：2026-10-17。适用依据：[已批准规格](../specs/2026-10-17-hedge-monitoring-design.md)、[决策与实施授权](../specs/2026-10-17-hedge-monitoring-design-decision-trace.md)、[实施计划](../plans/2026-10-17-hedge-monitoring.md)。

实施位置：`/Users/dayong/myspace/myproject/trade-ops/.worktrees/hedge-monitoring`；分支 `feat/hedge-monitoring`；基线 `8650599`。首次交付时保留 worktree，未 commit、push 或 merge，未改动其他工作区；用户随后授权合并到本地 `main`。`docs/standards/code-rules.md` 的变更来自用户更新的规范，同步到本 worktree 后遵循。

实现与离线验证完成。最终 Node 20.19.4：构建退出 0；完整回归 **1991 / 1991 通过，失败、跳过、取消均为 0**。真实钉钉群投递未联调，不能将 fake 成功视为生产报警已启用。

## 实施结果

- `/hedges.html` 提供全部任务入口、固定主状态、独立双腿/每单进度、当前动作及耗时、事实阶段、完整对账逐项结果、报警、通知历史和分页时间线。正常 EXECUTING 和 WAITING_HEDGE 也展示进度；短步骤可回看。首页确认结果提供只读定位链接，响应丢失不重发确认。
- 真实确认、准备、规划、提交、查回、GTC 与对账路径发布观测；网络等待前已有动作。增加快照保存和状态写入动作；不同腿独立标识。监控故障不能授权交易重试。
- schema v4 新增快照、不可变事件、报警和 outbox，沿用原独占连接；v1/v2 经原严格迁移至 v3，再事务升 v4。历史终态标 PRE_MONITORING，不补造报告或追认成功。
- 报告绑定完整规范订单证据和实际持久状态；CAS 失败、仅 observed_state、证据变化/损坏、覆盖缺口均不能得到完整性绿灯。独立 Decimal 构造器生成精确数量；报价币预算和已归一化 contractSize 不重复缩放。
- 服务端独立本地扫描应用已批准阈值；维持稳定异常键、升级/恢复/复发、持续提醒与故障覆盖。既有终态 FAILED/HEDGE_INCOMPLETE 保留待处置问题，通知接收不等于业务问题恢复。
- 钉钉使用内置 fetch/crypto，无新增 npm 依赖。outbox 先保存意图再发送；C 持续退避、全通道限流、未知结果、崩溃恢复和当前摘要均持久化。固定字段摘要保留失败点/期望/实际，转义 Markdown；完整脱敏链仍在页面和事件。

## 环境与最终命令

下列命令均在上述 worktree 执行；测试仅使用 fake gateway/sender/fetch、合成环境、内存或临时 SQLite。没有读取真实 `.env`、credentials 或业务数据库，没有调用交易所 API、启动生产入口或真实发送钉钉。

| 命令 | 退出状态 | 关键输出 / 证据 |
| --- | --- | --- |
| `npm ci --ignore-scripts`，随后 `npm rebuild better-sqlite3` | 各 0 | 安装锁定依赖并补齐 Node 20 原生绑定；未新增 package/lock 依赖 |
| `PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm run build` | 0 | `tsc -p tsconfig.json`；日志 `/tmp/hedge-monitoring-delivery-build.log` |
| `PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test` | 0 | `# tests 1991`、`# pass 1991`、`# fail 0`、`# skipped 0`；日志 `/tmp/hedge-monitoring-delivery-test.log` |
| `git diff --check` | 0 | 无空白错误 |
| `git diff --exit-code -- package.json package-lock.json` | 0 | 依赖声明及锁文件无变更 |

最初系统 Node 26 / 22 的回归发现 4 个既有 Error.stack 访问器相关失败；未为本功能修改既有堆栈逻辑。最终结论限定于实际验证的 Node 20.19.4，不能推断所有 Node >=20 均已验证。早期 Node 20 日志混有实施中的新增失败，未将其称作纯基线通过。

## 逐任务证据

阶段日志在 `/tmp/hedge-monitoring-taskN-red.log` / `taskN-green.log`（Task 1 红灯为 Node spec reporter），属于本次会话临时原始输出；以下保存关键结论，最终全量回归重新覆盖所有相关测试。各任务的编译缺口先补签名，表中红灯均为运行时业务断言失败，不把编译错误当成业务红灯。

| Task | 预期业务红灯（退出 1） | 实现与最终回归证据 |
| --- | --- | --- |
| 1 合同 / 数量 | 4 个断言失败：1 / 0.7 的残差、双零、长精度及报告适用性 | `tests/monitoring/hedge-monitoring-projection.test.ts`；手算残差 0.3、匹配 70.00%，非零残差不显示 100%，交易全局 Decimal 精度不变 |
| 2 存储 | 3 个断言失败：四表、事件事务回滚、与资金费率仓储兼容 | `tests/storage/sqlite-hedge-monitoring-repository.test.ts` 加既有 repository 测试；严格旧版本迁移、不可变事件、历史标记、v3→v4 失败回滚与损坏证据拒绝 |
| 3 进行中动作 | 暂停提交时当前动作不可见；写故障未降级 | `tests/monitoring/hedge-monitoring.test.ts`；并发错位、受理回执、准备/账户/GTC 规则/GTC 价格挂起可读、监控故障不改变提交次数 |
| 4 完整报告 | 单腿失败未保留另一腿检查、HEDGED 缺报告、observed_state 错刷新 | 同文件及 `tests/strategy/hedge-reconciliation.test.ts`；每单检查、明确未提交且不存在、状态 CAS 冲突、终态报告不续新 |
| 5 报警 | GTC 5/15 分钟与 30/60 秒边界不满足 | `tests/monitoring/hedge-alert-policy.test.ts` 与 monitoring / dispatcher 测试；包含阈值前、恰好、超过、守卫 30 秒、故障事务回滚、已知残差即时严重 |
| 6 单次协议 | 16 个签名/成功判定/超时/脱敏断言失败 | `tests/notifications/dingtalk-client.test.ts`、`tests/config/dingtalk-config.test.ts`；fake HTTP 与独立合成 HMAC，严格 0/"0"、重定向、429 body 挂起及错误码分类 |
| 7 通知生命周期 | 退避、UNKNOWN、意图落库、成功补保存、串行关停、冷却共 6 个失败 | `tests/notifications/notification-dispatcher.test.ts`；超过 24 小时、未知重启、SENDING 不抢占、成功只补保存、迟到/重复完成、关联摘要/修复、原冻结正文不变 |
| 8 API | 四路由、参数、执行中详情及游标 4 个失败 | `tests/http/hedge-monitoring.test.ts`；正常/失败 GET 均零写入与零交易调用、固定上界分页、坏游标/坏索引拒绝、列表不读取全部冻结通知历史 |
| 9 页面 | 正常执行不可见、刷新失败/隐藏未满足，共 2 个失败 | `tests/http/hedge-monitoring-ui.test.ts` 及既有 status/home VM 测试；1 / (0.6+0.1)、未知非零、纯文本、隐藏恢复、10 秒含 body、迟到响应/切换任务失效 |
| 10 组合 | focused main 测试缺少 monitoring 组合断言失败 | `tests/main.test.ts`、runtime-status / process-owner；观测接入和独占先于恢复，部分启动失败清理，停止发送/扫描并等待在途后关库，未配置通知仍正常恢复 |
| 11 验收 | 原 6 个验收中“终态 gap 撤绿”失败，其余 5 个通过 | `tests/acceptance/hedge-monitoring.test.ts` 三模式真实执行＋fake 网关、挂起查单独立报警、通知重试零新增订单、终态缺口；quote-budget 验收补监控断言 |

阶段 red/green 之后的审查补测中，发现的实现缺陷另有真实红绿记录：

- `sync-red.log`：快照落库/最终状态写入前动作列表为空；`sync-green.log` 验证写前发布及动作收尾。
- `boundaries-red.log`：失败 GET 的 total_changes 从 82 增到 85，通知正文复制原始嵌套证据/链接；`boundaries-green.log` 验证 GET 只更新内存诊断、后台持久报警，以及通知字段白名单/转义/恢复原因保留。
- `quantity-time-red.log`：报警数量来源时间缺失；`quantity-time-green.log` 验证来源为实际报告时间，只有检查时间更新不会新建摘要。
- `evidence/channel/matrix/history/actions/monotonic` 等补测记录覆盖报告数量与订单矛盾、通道修复、防止中间 fallback 误报、历史读取、同步规划收尾及亚毫秒计时误报。最终均由上述 1991 个测试复验。

审查追加的页面竞争和 gateway 挂起覆盖用于验证已有行为；没有声称这些后补验证全部经历新功能红灯。最后补 guard 边界时，初版测试夹具误把策略先对账成终态，出现一次测试失败；修正为 EXECUTING 的守卫事实后通过，生产规则未因此更改。

独立协议信号：Python 标准库合成向量 `timestamp=1729152000000`、`secret=synthetic-secret` 得到 `tRNw/hDqS8isepsZWwo8alEgUquwe3VpvsFq+Zed1hM=`，与发送器请求一致；未真实发送。实施时重新核对[官方发送文档](https://open.dingtalk.com/document/orgapp/custom-robots-send-group-messages)（页面更新时间 2025-06-24，本次抓取 2026-10-17），按官方闭集处理错误码，不解析 errmsg 猜测 310000 子类型。

## 主代理完整行为路径审查

按适用 Plan 与 `requesting-code-review` / `affected-path-review` 执行；Plan 要求无另行用户授权不派子代理，因此本次为主代理审查，不声称独立第二审查者结论。审查对象从基线到当前工作区的已跟踪差异及全部新增源码，包含路径上的未修改执行锁、网关归一化、仓储 CAS 和订单约束。

| 行为 / 字段链路 | 文件和符号 | 结论与证据 |
| --- | --- | --- |
| 确认→执行→网络副作用 | `ConfirmationService.confirm`、`HedgeCoordinator.confirmAndExecute/submitNew`、`hedge-observation.ts::observeAction/observeSyncAction` | 原复检顺序、operation lock、提交授权和原异常不变；旁路开始事件不证明成功。三模式和故障用例检查 fake 请求次数，通知重试不增订单 |
| 查回→身份/数量→持久快照→终态/GTC | `HedgeOrderEvidenceCollector.collect/lookup`、`HedgeReconciliation.run/runInternal/transition`、原 `attachOrderSnapshot` | 仍逐单收集并维持 firstPending；不新增查询。角色、请求基准、receipt、快照及状态进入报告；终态/GTC 仍由原完全对账授权。CAS false / observed_state 不造新证明 |
| 金额单位→证据修订→公开绿灯 | `hedge-monitoring-projection.ts::orderQuantities/evidenceRevision/assertApplicableReportEvidence`、`hedge-monitoring-read-model.ts::monitoringDetail` | 基础币与报价币分开，contractSize 不重复计算；报告数量需与绑定订单重新计算一致；适用、完整、CURRENT 和健康同时满足才验证完整性 |
| 观测→报警→outbox→真实发送边界 | `HedgeMonitoring.observe/scanOnce`、`evaluateAlerts`、`SqliteHedgeMonitoringRepository.commitObservation/claimDue/recordAttemptResult/coalesce`、`NotificationDispatcher.dispatch/savePending` | 无观测事务跨网络等待；报警与入队同事务；持久领取确认后才调用 sender。冻结参数/attempt 身份贯穿，未知不当失败、替代不假记接收，成功保存失败只补保存 |
| 上游响应→错误分类→修复/限流 | `DingtalkClient.send/configurationTag`、`notification-policy.ts::retryDelayMs`、`notification-payload.ts::notificationPayload` | 固定 HTTPS 主机、manual redirect、整体 10 秒；HTTP+业务码双确认。临时错误持续 C，明确永久错误待修复；等值标记隐藏，摘要保留关键实际证据与数量来源时间 |
| 只读 HTTP→分页→浏览器显示 | `registerHedgeMonitoringRoutes`、`monitoringList/monitoringEvents/monitoringAlerts`、`HedgeMonitoring.read`、`public/hedges.js::refresh/select/renderDetail` | GET 只读，故障不伪造健康零；游标绑定筛选及首轮上界，事件按来源/ID 去重。字符串数量、null、健康与完整性字段在 UI 校验；旧 generation/超时 body 不能覆盖新任务；过期撤绿 |
| 所有权→迁移→恢复→关停 | `prepareStrategySchema`、`migrateMonitoringSchema/assertMonitoringSchema`、`composeService/startService::closeResources` | 复用独占连接；扫描与发送先于恢复启动，关停等待使用者后关闭库；不靠租约超时接替旧进程。历史报告明确缺失，迁移失败回滚 |
| 敏感字段 / 兼容接口 | `configuredSecretValues`、`redactEvidenceText`、`publicMonitoringEvidence`、`buildServer` 既有安全 hooks | token/secret/sign/凭证 URL 在 HTTP、stdout、持久证据边界保护；不公开 repairTag。新入口不授予写操作，不宣称旧确认接口或钉钉支持上游幂等；既有 status/readiness 合同回归通过 |

最终审查未留下已知阻断缺陷。覆盖依据为上述场景和现有回归，不将测试通过解释为无限输入或真实外部系统的穷尽证明。

## 一致性核对

- ✅ 会话：详细进行中状态、页面＋钉钉、C＋当前状态汇总、worktree 实施均与已确认决策一致。
- ✅ 会话：未重新启用 UNKNOWN 永久暂停或有限次数截止；未增加交易重发、消警或重开入口。
- ✅ 会话：沿用指定技术栈、无新增 SDK，遵守真实配置/数据库/交易所/通知边界。
- ✅ 文档内部：spec 的基线能力与实施状态已区分；旧“待执行确认/未实施”段落改为设计阶段说明。
- ✅ 名称和口径：complete 与 quantitiesVerified、UNKNOWN 与 supersededBy、当前积压与历史未知含义一致。
- ✅ 横向：11 Tasks 的目标与实际文件/用例一致；fixture 内联组合、职责拆分及旧测试复用已在 Plan 明确。
- ✅ 首次交付描述：对应当时源码和验证结果，无额外 PR/commit 或部署声明；后续本地集成按用户新增授权执行。
- ✅ 调用传播：observer 为兼容可选参数，main 和测试组合均接入；新增健康/公开模型与 UI 使用一致。
- ✅ 配置：仅三项钉钉配置，名称、默认值、配对与修复规则在代码、`.env.example`、README、操作指南和 spec 一致。
- ✅ 环境：沿用单一部署模板，不读取真实环境文件；Node 20 验证与高版本已知兼容差异明确记录。
- ✅ 文档与 API：四个 GET、5 秒刷新/10 秒整体超时、隐藏恢复、历史兼容、报警阈值和 C 时序与源码一致。
- ✅ 验证边界：开发 build/test 命令已执行；生产启动、真实数据库迁移和真实通知不在本次验证中，未以此宣称部署完成。

一致性结论：通过。设计选型没有变化，实施细化已同步 spec、Plan、decision trace 和操作指南。

## 计划完成项复核

一致性检查后重新完整读取 Plan，逐项对照上表源码、测试和输出：共 57 项，原已勾选 0，本次新增勾选 57，剩余 0；11 个 Task 分别为 5/5/5/5/5/5/6/5/5/6/5 项。文件组织与 fixture 示意的实施适配已记录，不将未创建的示意 helper 伪称为实际符号。部署配置与真实钉钉联调明确列为交付边界，不计作已验证事项。

## 交付边界

页面与自动通知逻辑已实现；部署时需注入专用群机器人 token/加签 secret。配置缺失会明确显示 NOT_CONFIGURED，不能当作外部报警验收通过。鉴权修复标记的操作规则见[操作员指南](../../usage/operator-guide.md#对冲监控与钉钉报警)。

未知投递按 C 重试可能重复；接收仅证明钉钉接收，不证明已读。进程整体停止或事件循环卡死仍需独立外部探活。监控记录本期不自动清理，需随业务 SQLite 备份并关注容量；列表不读取全部事件/冻结通知历史，但全局摘要仍需读取任务当前事实。

首次交付时工作分支与未提交修改保留在上述 worktree，供直接审阅。后续本地合并另有用户授权；发布与真实机器人联调仍不在本次操作范围。

## 本地 main 集成与复验

2026-10-17，按用户“合并到 main”的授权提交功能 `894b796`（`feat(hedge): add progress monitoring and DingTalk alerts`），从 `8650599` 快进合并到本地 `main`，没有推送或部署。合并后源码、前端、测试及依赖声明与已审查的功能提交一致。验证完成后已移除本次功能 worktree 和已合并的功能分支；其他两个 worktree 保留。

主工作区另外 8 份串行对冲、持仓风险监控及可行性文档保持原内容，SHA256 核对 8 / 8 一致，未纳入本次提交。与本功能重叠的规范和设计旧稿已核对由实施版覆盖，原件备份在 stash `e99fbee5dbf8547e91b02169ab5c2eac9aafff58`（`backup: main hedge-monitoring drafts before local merge`）；没有把旧稿重新覆盖到实施文档。

| 命令 / 检查 | 退出状态 | 关键输出 / 证据 |
| --- | --- | --- |
| 功能 worktree：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test` | 0 | 合并前 1991 / 1991 通过；`/tmp/hedge-monitoring-premerge-test.log` |
| 主工作区：`git merge --ff-only feat/hedge-monitoring` | 0 | `Updating 8650599..894b796`、`Fast-forward` |
| 主工作区：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm run build` | 0 | `tsc -p tsconfig.json`；`/tmp/hedge-monitoring-main-build.log` |
| 主工作区：`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test` | 0 | tests / pass = 1991，fail / skipped / cancelled = 0；`/tmp/hedge-monitoring-main-test.log` |
| `git diff --check`；`git diff --exit-code 894b796 -- src public tests package.json package-lock.json` | 各 0 | 无空白错误；集成未改变已验证的源码、页面、测试或依赖 |

集成增量一致性复核：

- ✅ 会话：已执行用户要求的本地合并；没有引入新方案，未推送或部署，未触及真实交易所、配置、数据库或钉钉。
- ✅ 文档内部：Plan、decision trace 和本报告均区分首次交付状态与后续合并授权，最新集成结果一致。
- ✅ 跨文件：功能提交与主工作区源码、页面、测试一致，沿用前述完整行为审查和调用合同结论；提交说明与实际功能范围一致。
- ✅ 配置：集成没有新增或改变配置及默认值，仍沿用已核验的单一模板和三项钉钉配置。
- ✅ 文档与验证：README 的 build/test 在主工作区通过；API 和操作说明对应同一功能树，真实部署及通知联调边界不变。

计划复核：重新完整读取 Plan，共 57 项，原已勾选 57，本次新增 0，未完成 0；11 个 Task 的证据仍适用于本次快进集成。增量一致性结论：通过。

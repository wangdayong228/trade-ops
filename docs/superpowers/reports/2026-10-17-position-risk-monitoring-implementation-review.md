# 持仓风险监控实施与审查记录

> 历史分支验收记录：下文“未接入／待集成／schema5”描述 2026-10-17 状态。2026-10-18 用户已授权合并 main 并处理重复模块，最新接线、修复和 schema6 验证见[集成报告](2026-10-18-position-risk-main-integration.md)。

日期：2026-10-17。分支：`feat/position-risk-monitoring`。工作树：`/Users/dayong/myspace/myproject/trade-ops/.worktrees/position-risk-monitoring`；基点 `8650599`。依据为[已批准设计](../specs/2026-10-17-position-risk-monitoring-design.md)、[相邻决策记录](../specs/2026-10-17-position-risk-monitoring-design-decision-trace.md)及[八项计划](../plans/2026-10-17-position-risk-monitoring.md)。本报告记录离线验收，不代表生产权限或可达性验证。

## 交付范围

- Bitget 经典 USDT-FUTURES／USDT／single：全仓强平接近度＋ADL；逐仓另有保证金率。`crossedRiskRate` 数值分类未启用，缺失不会制造 G1 故障报警，页面和手册明确未覆盖账户级保证金率。
- OKX USDT SWAP、acctLv2/3/4：对应真实全仓保证金池／逐仓保证金率，以及每仓位强平接近度、ADL。多币对不虚构多个账户池；账户池可能受其他产品影响。
- 独立采集、精确阈值和两轮滞回、同库持久报警、三个只读 GET、5秒刷新页面、钉钉单次签名协议、共享 outbox 与 C 长期重试／当前状态摘要。
- 默认关闭风险采集；未配置钉钉有独立状态。风险配置或启动故障可见，不阻止既有订单恢复；停机等真实采集/发送结束再关 SQLite。

未迁入价格提醒、抵押借贷、链上余额、语音或定时健康通知。没有接入另一任务的交易 observer／对冲监控页面；共享基础复用不表示关联对冲计划全部完成。

## 行为路径审查

按 `affected-path-review` 从输入到最终读取/副作用审查，主代理内联执行；没有创建子代理。

| 行为与关键字段 | 文件及符号 | 验证依据 |
| --- | --- | --- |
| raw 字符串、账户模式、数量/方向、共享池、独立指标、来源完整性 | `risk-observation.ts::normalizeRiskReads`；`bitget-risk-source.ts::normalizeBitgetReads`；`okx-risk-source.ts::normalizeOkxReads` | 两家原始形状 fixture；经典/不支持模式、全仓多币对、零/负/空/重复、可用量为零仍有仓位 |
| q 交叉乘法、40位以上边界、保证金方向、ADL独立、恢复依据/模式/版本 | `risk-evaluator.ts::evaluateRisk/advance/compareMetric`；`risk-policy.ts` | 手算多头100/90、空头90/100均0.9；等号/相邻数；两轮、缺席、不适用、跨模式和版本重计数 |
| 观察、报警、事件和 outbox 的单事务；读取时索引/JSON/证据身份一致 | `sqlite-position-risk-repository.ts::applyObservation/saveTransition/snapshot`；`sqlite-hedge-monitoring-repository.ts::parseAlertRow/parseNotificationRow` | 真实 trigger 拒绝写入全回滚；损坏枚举/阈值/账户/索引不能表现健康；业务表不变 |
| schema3/已知4→5、对象白名单、未知/半安装拒绝、历史数据 | `sqlite-strategy-repository.ts`；`hedge-monitoring-schema.ts::migrateMonitoringSchema/upgradeV4MonitoringSchema/assertObjects` | 合成旧库、事务回滚、对象形状与全部 storage 回归 |
| 预算等待→CCXT throttle→签名→fetch→完整 body，逻辑截止与真实占位分离 | `ccxt-request-control.ts::controlledCcxtFetch/CcxtRequestControl`；`position-risk-monitor.ts::read/stop` | fake clock、暂停预算/响应头/响应体/忽略abort、5秒截止零晚出站、迟到丢弃、交易排队优先、429与独立账户 |
| claim提交→一次外部send→迟到证据→结果保存→重试/摘要 | `notification-dispatcher.ts::dispatch/savePending`；`sqlite-hedge-monitoring-repository.ts::claimDue/recordAttemptResult/coalesce`；`dingtalk-client.ts::send/waitForIdle` | UNKNOWN保留、成功落库失败仅重存、commit确认丢失零send、真实请求未结束零重叠、重启等待、错误attempt fail-closed |
| 当前严重才@、原冻结正文/退避继承、同实例摘要、30分钟提醒 | `hedge-monitoring.ts::newNotification`；`notification-summary.ts::riskNotificationPayload`；`enqueueRiskReminders` | 10:00→升级→恢复→14:00当前恢复摘要；原UNKNOWN仍未知；过期不提醒；配置修复、跨项调度 |
| 到期才合并、同实例新修订不能越过退避；共享通道聚合 | `sqlite-hedge-monitoring-repository.ts::dueAlerts/claimDue/notificationState`；`NotificationDispatcher::dispatch` | 6.1秒不生成摘要、10秒到期才合并/发送；损坏索引拒绝聚合为健康；HEDGE与POSITION_RISK共享sender及6.1秒间隔 |
| 本地GET→白名单DTO→textContent、分页、覆盖及通道状态 | `position-risk-routes.ts::registerPositionRiskRoutes`；`server.ts::buildServer`；`public/position-risk.js::refresh/render` | Fastify inject零交易调用/业务写；400/404/503；VM隐藏暂停、立即恢复、旧响应隔离、离线保留、超时续刷、无HTML插入 |
| 独占连接→配置/工厂→启动隔离→停止所有使用者→关闭连接 | `main.ts::composeRiskMonitoring/composeService/startService` | 默认false不创建risk source；配置/模块故障继续原服务；采集/通知停止闸门未释放时数据库保持打开 |

共享预算只覆盖登记的私有来源和资金费率public/IP预算；未登记交易路径仍保留CCXT节流，不宣称统一证明所有交易所端点配额。

## 审查发现及修复

以下均先用业务断言复现，再实现修复；编译错误不算 RED。

1. `PositionRiskMonitor::collect`：OKX设置返回成功但acctLv不支持时仍读依赖来源。现在先验证支持模式；不支持时只读settings并记录覆盖异常。
2. `PositionRiskMonitor::rememberGap`、风险仓储 `applyObservation`：写库失败后的成功轮次会清内存错误而无历史缺口。现在恢复观察的同一事务保存 `monitoring_gap`，保留起止/单调间隔/脱敏失败证据，不补造故障期健康历史。
3. 两家 `normalize*Reads`：重复仓位只降低完整性，第一行仍可作为可信恢复样本。现在该身份的指标全部INVALID，其他独立身份保留；OKX账户等级严格接受字符串。
4. `risk-evaluator.ts::advance`：规则版本改变仍可能累计旧恢复计数。现在同一版本才累计；通知明确“规则已变更”，不归因为市场自行恢复。
5. 风险仓储 `saveTransition`：相同墙钟/轮次重启后再次发生可能复用确定性旧ID。持久化新实例改用UUID并关联上一实例，旧实例与通知保留。
6. 共享仓储：加强DELIVERED不可改、冻结身份不可变、supersededBy不可重指；不匹配attempt保留冲突事件后抛精确错误。报警/快照/outbox的索引、JSON和风险证据身份不一致即拒绝读取/派发。
7. Dispatcher健康与页面：限流立即显示冷却，持久化失败显示STORAGE_UNAVAILABLE，配置缺失显示具体原因并输出状态变化诊断；页面合并响应先验证再替换，10秒本地读取超时后继续刷新。
8. `dueAlerts/claimDue`：先前在原重试未到期时生成摘要，新升级也可能先被领取。现在按同实例所有有效待发项的到期时间筛选，到期后才合并；领取再次阻止越过原退避。`notificationState` 以SQL校验及聚合提供全局计数、起点和冷却，overview不再加载全部历史通知正文；共享两来源发送间隔另有回归。

## 验证命令与结果

命令均在上述工作树执行，使用 Node 20.19.4，避免默认Node26与共享better-sqlite3 ABI冲突；未重编译共享node_modules。

| 命令 | 退出状态 | 关键输出 |
| --- | --- | --- |
| `PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm run build`，随后 `node --test dist/tests/notifications/*.test.js dist/tests/monitoring/*.test.js dist/tests/storage/*monitoring*.test.js dist/tests/storage/sqlite-position-risk-repository.test.js dist/tests/position-risk/risk-evaluator.test.js` | 0 | Task6阶段66项通过，0失败 |
| 同Node20环境 `npm run build && node --test dist/tests/main.test.js dist/tests/http/*.test.js` | 0 | Task7阶段510项通过，0失败 |
| 同Node20环境 `npm run build && node --test dist/tests/acceptance/position-risk-monitoring.test.js dist/tests/position-risk/position-risk-monitor.test.js` | 0 | 7项通过，含真实写入故障恢复缺口 |
| 同Node20环境 `npm run build && node --test dist/tests/position-risk/*.test.js dist/tests/storage/sqlite-position-risk-repository.test.js dist/tests/notifications/*.test.js dist/tests/acceptance/position-risk-monitoring.test.js` | 0 | 源身份、规则版本与新实例修复后相关检查通过 |
| `PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test` | 0 | 最终2009项通过、0失败、0跳过；包括既有对冲完全对账、一次GTC和不确定提交查回回归 |
| `git diff --check` | 0 | 无空白错误 |

路径审查补齐一致性、页面、聚合和跨来源发送回归后，最终全量2009项。原始日志为本机临时 `/tmp/position-risk-full-suite.log`，统计不是生产验证。新验收经fake来源→真实monitor/仓储→本地HTTP→fake通知→同实例WARNING升级CRITICAL及risk_upgrade事件→断网/重启待刷新→两轮恢复摘要贯通；原UNKNOWN保留，冻结正文不可变另有通知回归，交易网关createdRequests为0，strategies/strategy_orders为0。撤单/修改模式/杠杆未出现在风险端口及通知调用链中，既有交易验收同时运行。

## 一致性清单

- ✅ 对话：经典Bitget、仅CCXT、OKX三指标及真实共享池、G1后置均与7项确认一致；未恢复已否决的24小时截止或UNKNOWN长期暂停方案，未越过用户安全边界。
- ✅ 文内：当前spec、plan及本报告的范围、时序和完成结论一致；risk AlertState只代表POSITION_RISK，HEDGE使用共享HedgeAlert；历史设计/计划审查已标明阶段，不能当作当前未完成结论。
- ✅ 横向：8项实现与计划职责、提交范围及验收相符；前后端GET字段、通知共享合同和所有调用点一致；摘要只在原退避到期后形成，领取不能绕过退避。
- ✅ 配置：风险开关/JSON路径、钉钉三项配置与 `.env.example` 及解析器一致；全部支持部署沿用同一模板，默认关闭和不@全员一致；测试使用合成环境，不读取真实环境文件。
- ✅ 文档：README、操作说明、3条路由、默认阈值、共享表/单发送器与实际代码一致；Markdown本地链接均存在。G1与生产验证的限制保留，不将其描述为已完成能力。

结论：批准范围内一致性检查通过；Bitget全仓保证金率仍按已确认决定后置，不属于本期未完成项。

`post-verification-check` 在一致性检查后重新读取整个计划：共51项，原已勾45项，本次核销Task8的6项，最终51项已勾、0项未完成。20份文档的Markdown本地链接检查退出0，`MISSING_LINKS 0`；代码块与外部URL不作为本地文件检查。

## 安全与交接

所有新增CCXT测试注入fake fetchImplementation/transport；钉钉只用fake fetch/sender；数据库均临时/内存。子进程入口测试在临时目录使用合成环境，缺凭证或独占所有权失败发生在交易所访问之前。没有读取真实credentials、真实.env或业务SQLite，没有调用真实exchange（包括public）或钉钉，没有推送/合并/部署。

分支保留待集成。根工作区和对冲工作树不改；本工作树中预先带入的 `docs/standards/code-rules.md` 更新保持未提交，不把用户规范变更混入实现提交。当前规则已重新读取并遵守。

C可能重复通知；G1仍为Bitget全仓保证金率的后续证据门槛。当前实现不承诺生产权限、实际配额余量、钉钉可达性或恰好一次。

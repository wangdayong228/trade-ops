# 持仓风险与 main 集成、去重及复核

日期：2026-10-18。用户授权：本地合并 main，处理功能或模块重复。依据为已批准的[风险设计](../specs/2026-10-17-position-risk-monitoring-design.md)、[风险计划及合并补充](../plans/2026-10-17-position-risk-monitoring.md)和 main 已完成的对冲监控／串行循环。此次不新增交易行为或依赖。

## 合并范围与唯一职责

| 路径及符号 | 集成结果 |
| --- | --- |
| `src/main.ts::composeService/composeRiskMonitoring/startService` | 保留 main 的 observer、对冲页、串行循环及原恢复链；风险只装配采集生命周期。共用一个 `SqliteHedgeMonitoringRepository` 实例和一个 `NotificationDispatcher`，只有一个生产 `DingtalkClient`。先关闭循环受理，再等待采集与发送的真实在途结束；停止失败保留数据库所有权 |
| `src/storage/sqlite-hedge-monitoring-repository.ts` | 合并风险的原子意图、冻结参数和不可变终态，与 main 的有界历史读取、快照索引完整性校验；`notificationStats` 转接唯一 `notificationState` 聚合，避免两套计数／时间解释 |
| `src/notifications/notification-payload.ts::notificationPayload` | 统一正文入口，按来源调用风险格式器或 main 的对冲格式器；保留 main 的机器人错误码分类和风险的真实请求占位、迟到结果与成功只补保存 |
| `src/monitoring/hedge-monitoring.ts::scanOnce`、`hedge-monitoring-read-model.ts` | 对冲扫描和报警读取限定 HEDGE；风险持续提醒由共享 dispatcher 负责，不能被对冲 scanner 重复生成 |
| `src/http/server.ts::buildServer`、`public/index.html`、`.env.example` | 同时注册两类只读页面／API；首页只有一个主导航；钉钉配置只保留一组模板 |
| `src/storage/sqlite-strategy-repository.ts`、`hedge-monitoring-schema.ts` | 严格 schema6，兼容 v1/v2/v3、已知监控／循环 v4，以及两种已知 v5；保持事务迁移、未知结构拒绝和既有业务数据 |

所有交易所接入仍使用锁定 CCXT 4.5.68；独立风险源、交易和资金费率读取复用必要的预算装配点，没有引入交易所官方 SDK 或自行维护交易所 HTTP 协议。风险默认关闭，Bitget 经典 USDT-FUTURES/single 与 OKX 三指标范围不变。Bitget 全仓 `crossedRiskRate` 数值报警仍为已确认的后续事项 G1。

## 已确认审查问题与修复

1. `bitget-risk-source.ts::normalizeBitgetReads`、`risk-evaluator.ts::evaluateRisk/compatibleMode`：混合 posMode 使受影响指标无效；null 模式不能产生可信／恢复样本，保留上次已知模式用于冲突消除后的两轮恢复。测试从严重报警进入连续三轮冲突，证明不能解除，再用两轮合法样本证明能恢复。
2. `sqlite-position-risk-repository.ts::isAlertTrusted`：检查该指标的当前有效性、对象证据、账户身份依赖和新鲜度。ADL 读取失败不连带使新鲜强平指标失信；一次缺席导致 UNVERIFIED，不能 @ 全员。补充停用／重启后旧 COVERAGE 报警须有本进程新观察，不能把历史故障当作当前可信。
3. `position-risk-monitor.ts::read/collect`：在每个来源实际完成时记录单调时刻，校验及持久化成功后才续新鲜度。positions 在 t=0 完成、其他源在 t=4s 完成时，positions 仍在 t=30s 过期；迟到结果不续命，墙钟回拨不改变计龄。

原 4 个失败复现已迁入 `tests/acceptance/position-risk-review-regressions.test.ts`，先观察到 4 个业务断言失败再修复；停用／重启旧覆盖报警补充测试也先观察到预期失败。修复提交为 `6f74532`，后续共享整合中扩展可信度边界。

## 数据库版本裁决

两个分支各自使用“版本5”，结构不同，不能仅按版本号直接打开：main-v5 含循环和对冲监控；risk-v5 含风险扩展但没有循环表。当前统一为 v6。升级前验证旧元数据、业务表、全部对应监控／循环对象和外键，再在同一事务中补齐另一部分；混装、损坏和缺索引不能自动修复。

`tests/storage/position-risk-main-integration.test.ts` 分别覆盖两种 v5 的升级、最终阶段真实注入失败后的完整回滚、损坏拒绝及重开不重写。旧冻结通知 JSON 和不可变事件正文逐字保留。旧 v4 事件只增加明确的 HEDGE/null 默认索引列；原字段及正文保持不变。既有 v1/v2/v3 全链回滚、订单证据和资金费率保留回归继续运行。

## 验证证据

工作树：`.worktrees/position-risk-monitoring`。全部命令前缀为 `PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH`；未 rebuild 共享 node_modules。

| 命令 | 退出状态 | 关键输出 |
| --- | --- | --- |
| `npm run build && node --test dist/tests/acceptance/position-risk-review-regressions.test.js`（修复前） | 1 | 4 个业务断言失败，对应按指标可信度的两个方向、来源完成时间、模式冲突恢复 |
| `npm run build && node --test dist/tests/acceptance/position-risk-review-regressions.test.js dist/tests/position-risk/*.test.js dist/tests/storage/sqlite-position-risk-repository.test.js`（修复后） | 0 | 58 通过，0 失败 |
| `npm run build && node --test dist/tests/storage/position-risk-main-integration.test.js` | 0 | 两种 v5 共 6 项通过；升级前曾有 2 项按预期失败 |
| `npm run build && node --test dist/tests/storage/*.test.js dist/tests/http/hedge-monitoring.test.js dist/tests/monitoring/*.test.js dist/tests/notifications/*.test.js dist/tests/main.test.js` | 0 | 当时 688 通过，0 失败 |
| `npm run build && node --test dist/tests/monitoring/monitoring-coexistence.test.js dist/tests/acceptance/position-risk-monitoring.test.js` | 0 | 两类监控共用仓储／发送器，GET 不查所，风险提醒仅一份，fake 交易写入为零 |
| `npm run build && node --test dist/tests/acceptance/position-risk-review-regressions.test.js dist/tests/storage/sqlite-position-risk-repository.test.js dist/tests/monitoring/monitoring-coexistence.test.js` | 0 | 停用／重启可信度补充后 22 通过，0 失败 |

`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test` 最终退出 0：2422 通过、0 失败、0 跳过；包括串行循环、对冲完全对账、一次 GTC、不确定提交查回和新增风险回归。main 上验证在本地合并后补记。日志保存在本机 `/tmp/position-risk-*.log`，不是生产验证。

## 安全与复核边界

主代理内联复核了上述合并符号、共享调用方、schema 分支、配置、页面契约和既有交易接线；没有创建子代理。测试仅使用 fake gateways／transport／sender、合成环境和内存／临时 SQLite，process checks 发生在交易所访问之前的失败条件。没有读取真实 credentials、真实 `.env` 或业务数据库，没有调用真实交易所（包括 public endpoint）或发送真实钉钉。

根目录 7 份未跟踪文档已比较：3 份一致，其余只包含较早的批准／任务状态，采用分支中已完成并同步后的文档。合并前保留原副本备份；工作树用户规范更新与 main 完全一致，已备份并由 main 的同一内容保留。历史实施报告保留为阶段证据，当前拓扑和验证以本报告为准。

C 仍可能重复通知；本次未验证生产权限、实际配额余量或通知可达性。只做本地合并，不 push 或部署。

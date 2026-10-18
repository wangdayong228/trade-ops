# 合并后持仓风险审查修复验证

适用范围：修复用户确认的三项合并后审查问题，基线为 `cbbd8e1`。执行依据为[修复计划](../plans/2026-10-18-position-risk-review-fixes.md)和[已批准风险设计](../specs/2026-10-17-position-risk-monitoring-design.md)。沿用现有技术栈、CCXT、报警生命周期及共享通知通道；交付方式为本地提交并合并 main，不推送或部署。

## 修复与行为路径

1. **独立指标新鲜度**：`PositionRiskMonitor.collect/scanCoverage` 分别记录来源完整更新与成功解析响应的单调年龄。`SourceAge.responseAgeMs` 只在归一化和持久化成功后续期；`SqlitePositionRiskRepository.sourceFresh/isAlertTrusted/applyCoverageTick` 结合指标自身状态与账户身份依赖判断可信度。同一 OKX 响应 ADL 缺失，或 Bitget 逐仓 marginRatio 缺失时，有效强平指标继续可信；来源完整性缺口仍报警并在120秒升级。真正30秒过期、失败响应、模式冲突、时钟回拨及重启仍拒绝可信判断。
2. **按结束依据核实通知**：`SqlitePositionRiskRepository.isAlertTrusted` 复用 `risk-evaluator.compatibleMode`。持仓缺席要求新鲜完整清单仍无对象；Bitget 无估计强平价要求当前合法 NOT_APPLICABLE。监控启用、本进程刷新及新鲜身份依赖是共通门禁。真实归一化及连续两轮自然结束经 `NotificationDispatcher → SqliteHedgeMonitoringRepository.coalesce → fake sender` 输出具体依据，结束消息不@全员。
3. **风险 API 公开投影**：`registerPositionRiskRoutes` 的三个成功响应统一复用 `publicMonitoringEvidence`，`buildServer` 传入已有 secretProvider。概览通道故障、详情通知及事件递归过滤 repairTag、stack 和秘密值；内部持久化 repairTag 保留，继续支持签名配置修复判断。

复核另发现同一完整性缺口会清掉合法 NOT_APPLICABLE 或完整清单缺席样本的恢复计数。已补两项失败回归，再修复 `applyCoverageTick`：有效响应新鲜时保留这两类结束证据；响应真正过期或账户依赖失效仍清计数。针对性测试同时验证了缺口继续存在以及两轮结束可以完成。

## 测试证据

除明确标注 main 的一项外，命令在修复工作树运行；使用前缀：

```sh
PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH
```

| 阶段 | 命令（省略上述前缀） | 退出状态与关键输出 | 日志 |
| --- | --- | --- | --- |
| 基线 | `npm test` | 0；2422通过，0失败、0跳过 | `/tmp/trade-ops-risk-fixes-baseline.log` |
| 初次 RED | `npm run build`；`node --test dist/tests/acceptance/position-risk-merge-review-fixes.test.js` | 构建0；测试1，21通过、6项预期业务断言失败 | `/tmp/trade-ops-risk-fixes-red-build.log`、`/tmp/trade-ops-risk-fixes-red.log` |
| 初次 GREEN | 同上 | 0；27通过，0失败、0跳过 | `/tmp/trade-ops-risk-fixes-green.log` |
| 相关回归 | `node --test dist/tests/position-risk/*.test.js dist/tests/notifications/*.test.js dist/tests/storage/*position-risk*.test.js dist/tests/http/position-risk*.test.js dist/tests/acceptance/position-risk*.test.js` | 0；184通过，0失败、0跳过 | `/tmp/trade-ops-risk-fixes-targeted.log` |
| 复核追加 RED | `node --test --test-name-pattern='fresh Bitget no-estimate\|complete position-absence' dist/tests/acceptance/position-risk-merge-review-fixes.test.js` | 1；两项结束断言均得到 active=true，证明计数被错误清零 | `/tmp/trade-ops-risk-fixes-review-red.log` |
| 最终构建与回归 | `npm run build`；`node --test dist/tests/acceptance/position-risk-merge-review-fixes.test.js` | 0；31通过，0失败、0跳过 | `/tmp/trade-ops-risk-fixes-review-green-build.log`、`/tmp/trade-ops-risk-fixes-review-green.log` |
| 最终全量 | `npm test` | 0；2453通过，0失败、0跳过 | `/tmp/trade-ops-risk-fixes-full-final.log` |
| 合并后 main | `npm test` | 0；2453通过，0失败、0跳过 | `/tmp/trade-ops-risk-fixes-main.log` |
| 差异检查 | `git diff --check` | 0；无输出 | 当次工具输出 |

新增测试为 `tests/acceptance/position-risk-merge-review-fixes.test.ts`。风险计算的独立核对样本：OKX 空头标记价98、强平价100，接近度98/100=0.98，高于0.97严重阈值；缺失 ADL 不应抑制该新鲜严重指标的已配置@全员。

## 独立复核

按 requesting-code-review 与 affected-path-review 检查实际行为路径及未改动调用方。复用此前已核验模型的只读 reviewer，未让其修改共享文件。

- 通知与 HTTP reviewer：`node --test dist/tests/acceptance/position-risk-merge-review-fixes.test.js dist/tests/notifications/notification-dispatcher-risk.test.js dist/tests/http/position-risk.test.js`，退出0，47通过；`tsc --noEmit`、`git diff --check` 退出0。确认具体结束消息、无@全员、公开投影及内部标记保留。
- 风险 reviewer：先复现两种结束计数重置并报告；修复后 `node --test /tmp/trade-ops-risk-review-fixes-ending-completeness.mjs` 退出0、2通过，相关六组测试退出0、88通过。另核对两种结束依据 × 真实过期／账户依赖失败共四组反例，退出0，均为 recoveryCount=0、recoveryTarget=null、trusted=false。复核未发现剩余可操作缺陷。
- 主代理独立补正式 RED/GREEN 并运行最终全量验证，没有用 reviewer 的通过结论替代本地验证。

## 一致性清单

- ✅ 会话：落实三项已确认修复，保持经典 Bitget、OKX 三类风险指标和 CCXT 范围；未引入此前排除的业务能力或违反用户约束。
- ✅ 文内：计划、设计补充、操作员说明和本报告对完整性、新鲜度、结束依据及公开诊断的定义一致。
- ✅ 横向：实现与计划对应；`SourceAge` 可选字段保留旧调用语义，显式 null 不冒充成功；模式 helper 原语义不变；风险路由唯一装配入口已传入 secretProvider；报告描述对应实际差异。
- ✅ 配置：无新增依赖、环境变量、配置模板或 schema；未读取真实环境，不需增加跨环境配置。
- ✅ 文档：已同步风险设计和操作员说明，API 字段过滤与实际 HTTP 测试一致。

结论：一致性检查通过。离线证据限于 fake 来源、fake transport/sender、HTTP inject 及内存 SQLite；未访问真实凭证、真实环境文件、业务数据库、交易所 API 或钉钉，也未推送或部署。

## 本地交付

修复提交 `dfc1056` 已通过 fast-forward 合并至 main。合并后 Node20 全量测试退出0，2453通过、0失败、0跳过；计划9项均已核销。后续仅记录本次交付证据，无生产代码变更。

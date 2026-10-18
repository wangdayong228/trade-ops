# 两层自动集成测试交付报告

后续状态：用户在本报告交付后授权合入 main；合并冲突处理与合并后回归见[main 合并验证](2026-10-18-demo-trading-main-integration.md)。本文保留分支交付时的受测版本与证据。

已提供两条自动测试命令：离线集成回归，以及操作员单独启动的模拟盘验收。最终离线集成 **679/679 PASS**，全仓 **2550/2550 PASS**，两条命令均 exit 0，无失败、跳过或取消。真实模拟盘 D01–D06 全部 **NOT_RUN**。

使用说明见[简明手册](../../usage/demo-integration-test-guide.md)。原 Tasks 1–7 的离线证据保留在[原报告](2026-10-18-demo-trading-offline-verification.md)；本报告记录后续获批的[自动化计划](../plans/2026-10-18-demo-trading-automated-integration.md)，以[自动化设计](../specs/2026-10-18-demo-trading-automated-integration-design.md)替代原手动逐例操作要求。

## 版本与隔离

- 自动化实施基线 `ea008c0`；最终受测代码 `55256592cc170c6f7d0b2ed7bb0cc437af0dc6ce`。后续交付提交只更新文档和 timing。
- 分支 `feat/demo-trading-integration`；worktree `/Users/dayong/myspace/myproject/trade-ops/.worktrees/demo-trading-integration`。保留本地分支和 worktree，不合并、推送或部署。
- Node `v20.19.4`，TypeScript `7.0.2`，better-sqlite3 `12.11.1`。CCXT 安装包与 lockfile 为 **4.5.68**；该包内部 `ccxt.version` 实际导出 **4.5.67**，运行 manifest 的 `metadata.ccxt` 如实记录该导出值。已分别检查包元数据与 `node_modules/ccxt/js/ccxt.js`，没有升级或修改依赖。
- 测试命令使用 `env -i`，合成凭证、fake gateway/transport、独立 fake 账本与临时 SQLite。没有读取真实凭证、真实 `.env` 或业务库，没有访问交易所 API 或发送真实通知。已有默认库别名检查只比较路径/元数据，不打开业务库内容。
- 主代理顺序实施、审查；没有启动子代理，不宣称独立 reviewer 审查。

## 可复现命令与结果

下列命令的 cwd 均为上述 worktree。原始日志保留在 `/tmp/trade-ops-automation-evidence/`。

```sh
env -i PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:/usr/bin:/bin TMPDIR=/tmp npm run test:integration > /tmp/trade-ops-automation-evidence/integration-final.log 2>&1
env -i PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:/usr/bin:/bin TMPDIR=/tmp npm test > /tmp/trade-ops-automation-evidence/full-final.log 2>&1
```

| 命令 | exit | tests / pass | fail / cancelled / skipped |
| --- | --- | --- | --- |
| `npm run test:integration`（含 build） | 0 | 679 / 679 | 0 / 0 / 0 |
| `npm test`（含 build） | 0 | 2550 / 2550 | 0 / 0 / 0 |

关键输出分别为：

```text
# tests 679
# pass 679
# fail 0
# cancelled 0
# skipped 0

# tests 2550
# pass 2550
# fail 0
# cancelled 0
# skipped 0
```

安全入口 smoke 使用相同 `env -i` 前缀，两次均在配置/执行门禁失败、没有构造交易客户端：

| 命令 | exit | 关键输出 / 日志 |
| --- | --- | --- |
| `npm run test:demo -- --config /not-read-secret-file` | 1（预期） | `execute check failed: expected explicit --execute; actual missing`；`cli-final-no-execute.log`，未读取该路径 |
| `npm run test:demo -- --config /Users/dayong/myspace/myproject/trade-ops/.worktrees/demo-trading-integration/docs/usage/demo-test.example.json --execute` | 1（预期） | `baseQuantity check failed: expected explicit positive decimal string; actual missing-or-invalid`；`cli-final-empty-quantity.log` |

最终日志 SHA-256（上述目录内文件）：

```text
integration-final.log          a80680ec7a44895b2a15bd8710af0366a07e6bc69d19a69220c68c5f30c9be42
full-final.log                 c35a196569b8525e3f4d6657c710665279360ebf7dbcf84ed0502f82434b4e56
report-marker-red.log          f2dd33bb4c7701478afa491031b64e35f77db209c271d221070640aa8cb2fafa
report-marker-green.log        01f5de99cea991c58c71a5879284afaed775acfcec7bad4e14d353585c58ec9f
cli-final-no-execute.log       4c212058e28692a103294d805af8e4c18e022689f1232a8f6b0d74666319bd21
cli-final-empty-quantity.log   22487202ca557f644fab725e6536dcce511260c2402f8d3a3625e1feacacd97f
```

## 自动流程的离线证明

[真实子进程全链路测试](../../../tests/demo-test/runner-integration.test.ts)中的 `runner drives actual HTTP service, loses confirmation responses and restarts against an independent durable fake exchange` 使用真实 `runDemo`、HTTP 预检/确认、临时业务库，以及独立持久 fake 交易账本和原始字段观察器。

实际执行六组单次、六组两轮和一组十轮，共 **28 个子任务、56 次模拟最终 POST**。13 次 HTTP 确认响应全部在服务端受理后丢弃，每个原任务只确认一次，所有 client ID 唯一。捕获实际活跃任务后停机、等待退出、沿原库重启，再核对原 ID、提交次数与独立账户变化。该 fixture 注入 25ms 监控间隔以加速离线测试；联网入口不传该覆盖参数，沿用应用正常间隔。

| 证据范围 | 测试文件与符号 |
| --- | --- |
| 显式执行、严格配置、无可交易默认量、聚合缺失/跳过/取消不能通过 | [config.test.ts](../../../tests/demo-test/config.test.ts)：`demo config requires explicit execute and an absolute config path`、`offline integration does not turn skipped, cancelled, empty or timed-out runs into success` |
| 发送前可靠证据、重复 transport 分别计数、写失败零发送、父断连阻断 | [evidence.test.ts](../../../tests/demo-test/evidence.test.ts)：`signed create attempts are durable before send, retries counted and secrets excluded`、`submission admission is rechecked at the final transport boundary after parent loss` |
| 原始订单与 fills、基础币/张数、手续费符号、分页 | [observer.test.ts](../../../tests/demo-test/observer.test.ts)、[observer-integration.test.ts](../../../tests/demo-test/observer-integration.test.ts)：`raw read-only observer verifies both original legs with ${spotId} spot`；字段依据见[合同](../../references/demo-test-observation-contract.md) |
| 独立手算 S/C、精确零残差、原 ID、重复 POST、费用与持仓 | [accounting.test.ts](../../../tests/demo-test/accounting.test.ts)：`independent hand calculation checks 600+400 contracts, gross base and signed fees`、`account audit distinguishes spot cash, swap cash, funding, fees and extra positions` |
| 确认丢响应、GTC 超时、D04 缺覆盖、前例异常阻断下一例 | [suite.test.ts](../../../tests/demo-test/suite.test.ts)：`unknown confirmation never repeats authorization or creates a replacement task`、`each case checks independent account deltas before authorizing the next case` |
| 正常退出/同库重启、父进程死亡、实际 SIGKILL、stop/restart 竞争 | [process.test.ts](../../../tests/demo-test/process.test.ts)：`actual runner death disconnects its application and closes the HTTP listener`、`shutdown timeout obtains actual SIGKILL exit evidence and is not a clean exit` |
| 所有状态/退出码、秘密脱敏、失败保留标记、报告写失败 | [report.test.ts](../../../tests/demo-test/report.test.ts)：`report write failure cannot produce a successful return or release account markers`、`foreign marker blocks final success before releasing any account marker` |
| 原五点 SIGKILL 和 O01–O15 | 离线入口继续运行[原报告](2026-10-18-demo-trading-offline-verification.md)的 acceptance、协议、隔离与恢复测试；没有以本轮 fake 成功替代真实模拟盘结果 |

## 完整路径审查

使用 `affected-path-review` 审查输入到最终副作用，包括路径上的未修改代码。审查范围与关键字段如下：

| 路径、文件与符号 | 核对内容 |
| --- | --- |
| [config.ts](../../../src/demo-test/config.ts) `readDemoTestArguments/parseDemoTestConfig` → [main.ts](../../../src/demo-test/main.ts) `runDemoTest` | 先执行标记再读配置；数量、短/十轮、timer、端口、输出绝对路径；新 run ID 与目录 |
| [exchange-environment.ts](../../../src/config/exchange-environment.ts) `resolveDemoRuntimeEnvironment` → [process.ts](../../../src/demo-test/process.ts) `start` → [demo-main.ts](../../../src/demo-main.ts) `runDemo` | demo 白名单、最小 env、固定专用库/回环端口；不走 dotenv、正式凭证或通知 |
| [main.ts](../../../src/main.ts) `composeService/startService` → [sqlite-runtime-binding.ts](../../../src/storage/sqlite-runtime-binding.ts) `checkRuntimeBinding` | 所有权与绑定先于 gateway；沿原库重启；后台关闭；停机关闭 admission、等待真实退出 |
| [server.ts](../../../src/http/server.ts) `buildServer` 中预检/确认路由；[hedge-loop-routes.ts](../../../src/http/hedge-loop-routes.ts) `registerHedgeLoopRoutes` → [confirmation-service.ts](../../../src/strategy/confirmation-service.ts) `confirm` | 原任务 ID、风险确认、保存授权、未知响应只查原 ID，不再次 confirm |
| [hedge-coordinator.ts](../../../src/strategy/hedge-coordinator.ts) `confirmAndExecuteOwned` → [ccxt-exchange-gateway.ts](../../../src/exchanges/ccxt-exchange-gateway.ts) `createConfiguredCcxtExchange` → [evidence.ts](../../../src/demo-test/evidence.ts) `createSubmissionTransport` | 本地计划、角色、client/exchange ID、side、开空、market、size/报价预算/张数、限价；最终模拟头/请求预算、发送前 fsync、一次 POST |
| [observer.ts](../../../src/demo-test/observer.ts) `observeOrders/account/readPages` → [accounting.ts](../../../src/demo-test/accounting.ts) `auditCase/auditAccount` | GET-only 独立解码；字段/单位/费用/完整分页，S/C、钱包现金和 UPL 分开；缺证据 BLOCKED、已知矛盾 FAIL |
| [suite.ts](../../../src/demo-test/suite.ts) `waitSingle/runLoop/accountCheckpoint`；[hedge-loop-service.ts](../../../src/strategy/hedge-loop-service.ts) `advanceOwned`；[order-monitor.ts](../../../src/strategy/order-monitor.ts) `recover` | 每例独立账户核对后才授权下一例；应用完全对账后才推进下一轮；最终逐子任务复核实际轮数、完成顺序与全部原 ID |
| [process.ts](../../../src/demo-test/process.ts) `stop/restart` → [child.ts](../../../src/demo-test/child.ts) `startDemoTestChild` → [report.ts](../../../src/demo-test/report.ts) `finish/diagnosticError` | disconnect 停止新提交，restart 不越过外部 stop；真实 exit、SIGKILL 判非正常；失败标记保留、错误链脱敏且报告退出码一致 |

审查中复现并关闭的缺陷：

| 定位与问题 | RED → GREEN 证据（日志名；均在证据目录） |
| --- | --- |
| `accounting.ts auditAccount`：全局 Decimal 40 位吞掉大余额旁的微小成交；改用独立 512 位实例 | `review-red.log` 中 tiny-fill 测试失败 → `review-green.log`、最终全仓通过 |
| `accounting.ts auditCase`：只比 sell、不核实开空；补最终提交与远端 position side 检查 | `review-red.log` 中 opening-short 测试失败 → `review-green.log`、最终全仓通过 |
| `suite.ts accountCheckpoint`：仅最终核账，前例现金异常仍继续授权 | `checkpoint-red.log` 1 fail → `checkpoint-green.log` 4 pass；最终全仓通过 |
| `process.ts restart`：外部 stop 与重启竞争会留下新进程；增加 generation admission | `restart-race-red.log` 1 fail → `restart-race-green.log` 5 pass |
| `accounting.ts requireEvidence`：缺费用错误标 FAIL；改为缺证据 BLOCKED | `evidence-status-red.log` 1 fail → `evidence-status-green.log` 5 pass |
| `report.ts diagnosticError`：AggregateError 内原失败丢失；保留每个子错误与 cause 并脱敏 | `diagnostics-red.log` 1 fail → `diagnostics-green.log` 12 pass |
| `report.ts finish`：标记归属异常/删除失败时磁盘报告仍 PASS；先核对全部归属，失败写 REPORT BLOCKED 和非零退出码，不删除外来标记 | `report-marker-red.log` exit 1 / 2 fail → `report-marker-green.log` exit 0 / 10 pass（含真实 runner） |

最后一项复现与复验命令（均带前述 `env -i` 前缀）：先 `npm run build`，再 `node --test dist/tests/demo-test/report.test.js` 得到 RED；修复后 build，再 `node --test dist/tests/demo-test/report.test.js dist/tests/demo-test/runner-integration.test.js` 得到 GREEN。最终两套命令覆盖全部修复。审查未遗留已复现的阻断项。

## 一致性与计划核对

- ✅ 会话：两层自动测试、简单手册、代理仅离线；未恢复手动逐例验收要求，未越过凭证/交易/通知边界。
- ✅ 文档内部：本报告、设计、手册分别明确离线 PASS 与联网 NOT_RUN；缺 D04 不通过，D03 条件缺席可接受。
- ✅ 跨文件：实现对应计划 Tasks 1–7，提交说明对应实际改动；客户端工厂新增可选 transport 的调用方已全部接线。
- ✅ 配置：全部 JSON 字段出现在样例和校验中，数量占位被实际 smoke 拒绝；六项 Demo 凭证/别名沿用既有模板，生产入口合同保持。CCXT 包版本与导出标识差异已明示。
- ✅ 文档与命令：两个 npm 入口实际存在；离线命令已执行，模拟盘命令仅执行上述安全失败 smoke，完整联网验收留给操作员。
- ✅ `post-verification-check`：完整重读自动化计划，共 28 项；原已勾 24 项，本次新增 4 项，剩余 0 项。原计划 41 项保持完成。

交付检查命令 `python3 /tmp/trade-ops-automation-evidence/check-delivery.py`，exit 0：本地文档链接 46 个、缺失 0，源码符号 PASS，6 份日志哈希一致，计划分别为 28/28 与 41/41。结果保存 `delivery-check.log`。`git diff --check` exit 0。

真实模拟盘覆盖、费用字段实际可用性与自然挂单状态均 **NOT_RUN**。完整联网验收由操作员填写自己的配置后执行；成功保留已知配平模拟持仓，不自动平仓、撤单或续跑中断套件。原始日志位于临时目录，需长期保留时请连同本报告归档。

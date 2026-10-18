# 模拟盘接入离线验证报告

结论：已批准计划 Tasks 1–7 的实现、测试、审查与操作说明已交付。最终全仓 **2514/2514 PASS，fail 0、skip 0、cancelled 0，exit 0**。所有联网能力门禁及 D01–D06 为 **NOT_RUN**，不声称模拟盘验收通过。操作员交接见[验收手册](../../usage/demo-integration-test-guide.md)。

## 版本、隔离与证据位置

- 实施基线 `cc6b788`；最终受测代码 commit `867092b69992829a66dbe5a1f8be9e3b1079bbe0`；后续交付提交仅同步文档与 timing，不改变受测代码。
- 分支 `feat/demo-trading-integration`；worktree `/Users/dayong/myspace/myproject/trade-ops/.worktrees/demo-trading-integration`。保留分支和 worktree；没有合并、推送或部署。
- Node `v20.19.4`、npm `10.8.2`、CCXT `4.5.68`。依赖未升级，沿用只读的祖先目录 node_modules，没有 rebuild 原生依赖或修改共享依赖。
- 全部测试命令清空继承环境，只保留固定 PATH/TMPDIR。测试使用合成凭证、fake gateway/最终 transport、临时或内存 SQLite；子进程环境仅含固定 `TZ=UTC`，未注入 fetch 立即失败。
- 没有读取真实凭证、真实 `.env` 或业务数据库，没有访问任何交易所 API、提交/撤销真实订单或发送真实通知。dotenv 用例仅使用测试自己创建的临时文件。默认库路径比较只用路径解析/元数据，不打开其内容。
- 原始完整日志保留在 `/tmp/trade-ops-demo-evidence/`，不复制进仓库。`baseline.log` SHA-256 `e6d072c0a350fa2a9209dca7aeb03c522ef16632ccee4c80672b4acc9b4a877e`；`final.log` SHA-256 `c1bcb05b09e0cfbf7b8613a3773e35f9dbc734b80d116481ceeb55a860aab20b`。

## 命令与结果

所有命令 cwd 为上述 worktree。每个 `npm`/`node` 命令均加固定前缀：

```sh
env -i PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:/usr/bin:/bin TMPDIR=/tmp
```

每组先执行同前缀的 `npm run build`，退出 0 后才执行表中 `node --test`。编译错误不计行为 RED。表中路径均相对 cwd，日志名相对证据目录；所有 GREEN 都是 tests=pass、fail=0、skip=0。

| 阶段 | 测试命令（连同上述前缀即完整命令） | exit / tests / pass / fail / skip | 日志 |
| --- | --- | --- | --- |
| 实施前基线 | `npm test` | 0 / 2453 / 2453 / 0 / 0 | baseline.log |
| Task 1 | `node --test dist/tests/config/exchange-environment.test.js dist/tests/logging/logger.test.js dist/tests/exchanges/ccxt-gateway.test.js` | 0 / 354 / 354 / 0 / 0 | task1-green.log |
| Task 2 | `node --test dist/tests/storage/sqlite-runtime-binding.test.js dist/tests/storage/position-risk-main-integration.test.js` | 0 / 16 / 16 / 0 / 0 | task2-green.log |
| Task 3 | `node --test dist/tests/exchanges/ccxt-environment.test.js dist/tests/exchanges/ccxt-request-control.test.js dist/tests/exchanges/ccxt-gateway.test.js dist/tests/position-risk/ccxt-risk-source-factory.test.js` | 0 / 341 / 341 / 0 / 0 | task3-green.log |
| Task 4（含路径回归） | `node --test dist/tests/main.test.js dist/tests/demo-main.test.js dist/tests/http/runtime-status.test.js dist/tests/http/runtime-environment.test.js dist/tests/http/runtime-environment-ui.test.js dist/tests/http/status-ui.test.js dist/tests/config/exchange-environment.test.js` | 0 / 175 / 175 / 0 / 0 | task4-green.log |
| Task 5 | `node --test dist/tests/acceptance/hedge-integrity.test.js dist/tests/acceptance/hedge-loop.test.js dist/tests/acceptance/hedge-opening.test.js dist/tests/acceptance/quote-budget.test.js dist/tests/strategy/hedge-coordinator.test.js dist/tests/strategy/hedge-reconciliation.test.js dist/tests/strategy/order-monitor.test.js` | 0 / 321 / 321 / 0 / 0 | task5-green.log |
| Task 6 | `node --test dist/tests/acceptance/hedge-crash-recovery.test.js` | 0 / 6 / 6 / 0 / 0 | task6-green.log |
| 审查 UI 回归 | `node --test dist/tests/http/hedge-loop-ui.test.js dist/tests/http/server.test.js dist/tests/http/runtime-environment-ui.test.js` | 0 / 405 / 405 / 0 / 0 | review-ui-green.log |
| 审查路径与专项风险回归 | `node --test dist/tests/config/exchange-environment.test.js dist/tests/demo-main.test.js` | 0 / 20 / 20 / 0 / 0 | review-path-green.log |
| 审查协议回归 | 同 Task 3 命令，增加 production/503/Request 方法用例 | 0 / 347 / 347 / 0 / 0 | review-request-green.log |
| 最终全仓 | `npm test` | 0 / 2514 / 2514 / 0 / 0 | final.log |

最终完整命令：

```sh
env -i PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:/usr/bin:/bin TMPDIR=/tmp npm test > /tmp/trade-ops-demo-evidence/final.log 2>&1
```

关键输出：

```text
1..2152
# tests 2514
# pass 2514
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

RED 证据（均 exit 1）：Task 1 既有凭证/脱敏缺失 6 fail；Task 2 接口骨架缺绑定校验 8 fail；Task 3 缺最终头/工厂模拟设置 6 fail；Task 4 启动隔离 4 fail、页面骨架 2 fail、悬空默认库别名 1 fail；Task 6 账本骨架未实现 1 fail。对应 `task1-red.log`、`task2-red.log`、`task3-red.log`、`task4-red.log`、`task4-ui-red.log`、`task4-path-red.log`、`task6-ledger-red.log`。Task 5 和五个进程恢复点验证既有交易规则，没有为其制造生产行为 RED；初始装置/断言校正不算产品缺陷。

首轮全仓为 exit 1（2506 tests、289 fail），全部失败指向两套旧浏览器装置缺少新共享脚本所需 DOM API；完整失败日志另存 `final-initial-ui-failure.log`。补齐装置后 UI 405 PASS，最终全仓 2514 PASS。新增测试中原先误认为确认下一轮不会提交，以及边界 fixture 未提供原单，均按源码与既有规则校正；未修改交易状态机。

## O01–O15 可复现覆盖索引

以下全部为离线 PASS。名称中的 `${...}` 表示该文件实际参数化测试符号。既有单元层通过仓储/fake 快照设置边界状态，单列复用，不冒充真实交易或 SIGKILL。

| ID | 文件与测试符号 | 关键断言、证据层次 |
| --- | --- | --- |
| O01 | `tests/acceptance/hedge-loop.test.ts` `${mode} completes with ${spotExchangeId} spot and the other exchange as contract`；`tests/acceptance/quote-budget.test.ts` `${mode} hedges actual Bitget base fills above the estimated target using a persisted quote budget`；`tests/exchanges/ccxt-gateway.test.ts` contract-size/quote cases | 复用三模式×双角色，1000×0.001 基础币换算、报价币预算与实际成交；Task 5 回归命令及最终全仓 |
| O02 | `tests/acceptance/hedge-integrity.test.ts` `${spotId} spot / ${deficit} deficit: lost response, hidden original, failed attach and concurrent recovery retain one 0.4 GTC` | 新增四组合，真实 compose/create/confirm/协调器/仓储路径；独立账本期望 1/0.7、残差0.3、原GTC0.4、总单3、轮1；完成后1/1才允许下一轮 |
| O03 | `tests/strategy/hedge-reconciliation.test.ts` `keeps an active ${status} market order pending` 与 `testCase.name` 决策表；`quote-budget.test.ts` `canceled quote order hedges its actual partial fill while retaining unspent quote` | 复用 open/unknown、closed少于目标、取消带成交；只用实际成交，未可靠终态不补 |
| O04 | `hedge-integrity.test.ts` 同 O02；`hedge-loop.test.ts` `remote acceptance with lost response and temporarily invisible planned orders recovers only original IDs after process replacement` | 独立账本先受理后丢响应，原单隐藏时仍非终态，只查询原ID，提交次数不增；文件重组与真实退出分别注明 |
| O05 | `hedge-loop.test.ts` `remote success followed by local snapshot persistence failure queries the same orders after replacement`、`rollback verification failure poisons the one shared connection and replacement validates intact rows`；O02 | 复用事务未知/回滚核验；新组合交叉注入 attach 失败，无伪造完成/重发 |
| O06 | `hedge-integrity.test.ts` 同 O02；`hedge-loop.test.ts` `one HTTP authorization executes ten serial rounds and GET never advances the loop`；`hedge-coordinator.test.ts` `a second confirmation and a failed competing claim never submit any role twice` | 多次/并发恢复、重复确认；GET 的 total_changes 和账本查询次数均不增 |
| O07 | O02；`hedge-reconciliation.test.ts` `reconciles an existing GTC: ${name}`、`keeps an unknown GTC pending` | 新组合产生真实原GTC，部分成交仅等原单；复用未成/撤/拒边界，完全对账后不完整且无替代单 |
| O08 | `hedge-reconciliation.test.ts` 决策表、`uses full residual-price product precision: ${name}`、`authorizes a residual exactly on the ${name} boundary`、`authorizes a residual above minimum notional without enlarging or rounding its amount`；`quantity-normalizer.test.ts` | 双零/单零/缺均价、精度和金额下/等/上边界；新增上边界允许0.011×1000=11≥10，量不放大；种子单元层与组合层分开 |
| O09 | `hedge-reconciliation.test.ts` `rejects invalid local topology: ${name}`、`blocks remote ${name} mismatch`、`blocks ${name} against persisted evidence`、`blocks a decision when an order revision changes after evidence collection` | 角色/身份/累计回退或矛盾/旧报告阻断；gateway raw缺字段测试复用，不由旧绿灯推当前完整 |
| O10 | `confirmation-service.test.ts` `invalidates every changed market, quantity, and account field`；`hedge-coordinator.test.ts` `does not retain a GTC authorization after its account guard fails`、`runs reconciliation before any account guard in WAITING_HEDGE`；`hedge-loop.test.ts` drift cases | 提交前重核、余额/规则/模式/杠杆异常阻断；已有单继续查回，不改账户设置 |
| O11 | `hedge-loop.test.ts` `0.8 actual fill requires an additional tail round`、`2.5 total with cap 1 requests 1, 1, 0.5`、`${mode} counts legal quote-budget excess from actual base fills`、十轮案例 | 按实际量累计，尾轮/超额单列，前轮可靠完成才开下一轮，ID唯一 |
| O12 | `hedge-loop.test.ts` `failed parent diagnostic persistence does not interrupt original child recovery`、`${failure} child stops the loop after full reconciliation and never reactivates`；O02 | 父诊断保存失败不打断子单查回；失败/终态不复活；新组合交叉故障保留原单 |
| O13 | `exchange-environment.test.ts` 全部配置案例；`sqlite-runtime-binding.test.ts` 全部绑定案例；`demo-main.test.ts` `binding rejection happens before factories, monitoring, recovery and listen`、第二进程/入口/risk案例；`ccxt-environment.test.ts` 与 `ccxt-request-control.test.ts`；`logger.test.ts` `production, demo and notification secrets are all removed from operational errors` | demo无正式回退、独立库/别名、异常对象和SQLite失败、dotenv零读取、拒绝前零factory/transport；实际SDK最终头、生产无模拟头、503 POST一次；14项合成秘密脱敏 |
| O14 | `hedge-crash-recovery.test.ts` `durable remote ledger survives reopen and records a rejected duplicate attempt` 及 `real SIGKILL at ${checkpoint} preserves original IDs and allows no replacement submissions` | 五点实际触发；父持久远端账本与子业务库分离；SIGKILL后等待退出再重开；原ID/尝试/成交/轮序核对，超时失败、不skip |
| O15 | `tests/monitoring/hedge-monitoring.test.ts` `monitoring write failure is visible and cannot cause duplicate orders`、`lookup failure on one leg preserves checks of the other leg and leaves residual unknown`；`tests/notifications/notification-dispatcher.test.ts` `unknown delivery persists an attempt and retries on the original chain without any trading calls`；`tests/position-risk/position-risk-monitor.test.ts` `monotonic staleness is unaffected by wall-clock rollback and stop waits for true completion`、`a real storage failure leaves durable coverage-gap evidence after recovery`；HTTP页面测试 | 复用读写失败、unknown/stale、通知失败与风险缺口；demo无资金采集/外部发送器；风险专项fake来源、别名与页面合同一致 |

O02 手算例忽略费用；另列合成现货费用0.001、净到账0.999的核账口径，不声称已验证远端收费模型。两家 UI 的实际费用/净变化仍需 D 系列独立核账。

## 五个实际退出点

| 检查点 | SIGKILL 前持久事实 | 原库恢复断言 |
| --- | --- | --- |
| authorized | RUNNING父、EXECUTING子，计划0、远端尝试0 | 可正常计划并首次提交一次；最终2市价+1原GTC |
| planned | 两市价计划已保存，远端尝试0 | 原client ID反复查无仍未知，不自动重发；轮数1 |
| remote-accepted | 远端两单已事务提交，两本地计划仍未attach | 原ID找回两市价，仅生成一次0.4GTC |
| gtc-partial | 原GTC0.4累计成0.1；本地WAITING_HEDGE | 仍等原单，累计1/0.7，原尝试3，无0.3替代单 |
| child-hedged | 子已可靠HEDGED，父尚未推进 | 原累计1/1，原尝试3；仅追加唯一下一轮，原ID不变且各尝试一次 |

检查点由公开方法与测试专用 gateway/协调器包装固定，无生产 crash 开关、随机 sleep 或业务状态 UPDATE。每次等待/退出均5秒超时；父账本保存全部 create 尝试，重复尝试先持久化再报错。该证据验证进程退出，不保证硬件断电或磁盘故障。

## 完整行为路径审查

使用 `affected-path-review`，由主代理按批准计划顺序实施并审查，没有启动子代理。覆盖：入口/显式env→白名单/凭证/路径→所有权→绑定→原仓储v6→工厂→恢复/调度；CCXT签名→共享预算→最终transport；RuntimeStatus/环境路由→四页脚本；对账→原GTC→父子推进，以及失败清理与秘密投影。

| 定位 | 发现、修复与证据 |
| --- | --- |
| `src/config/exchange-environment.ts:57 resolveDemoRuntimeEnvironment` → `src/main.ts databasePath` | 默认库路径加尾空白会先通过比较、随后被trim；补拒绝首尾空白。`review-path-red.log` exit1 / 1fail → `review-path-green.log` exit0 / 20pass |
| `src/exchanges/ccxt-request-control.ts:80 controlledCcxtFetch/validateRequest` | Request内method和预算等待后的method需重新验证GET；合并Request取消信号、等待前后验证环境/方法。`review-request-red.log` exit1 / 2fail → `review-request-green.log` exit0 / 347pass |
| `tests/http/server.test.ts browserHarness`、`tests/http/hedge-loop-ui.test.ts browser` | 旧装置缺getElementById；补DOM与独立只读环境响应，实际加载共享脚本，保留原交易流断言。UI 405pass；最终全仓2514pass |

所有上述发现已关闭；复核未遗留可复现的阻断项。不修改既有对账、一次GTC、串行授权、手续费口径或业务schema版本。

## 一致性与边界

- 会话：用户已批准离线实施；只保留本地分支，没有合并/推送/部署或越过网络/秘密边界。
- 文档内部：计划状态、设计历史基线、离线PASS与联网NOT_RUN职责一致；“恢复查询”与“重发提交”不混用。
- 跨文件：运行身份/凭证/绑定/CCXT来源/风险别名/只读路由/四页字段与计划一致，所有调用方已接线。
- 配置：普通入口默认production；专用demo要求显式环境、别名、绝对无首尾空白路径及非3000端口；模板/白名单/手册一致。
- 文档：README与操作员说明指向可用 `start:demo` 及范围说明；手册逐例三方核账、活跃恢复、六组短循环/十轮与收尾齐备。

交付检查命令 `/usr/bin/python3 /tmp/trade-ops-demo-evidence/check-delivery-docs.py`，exit 0：本地文档链接 41 个、缺失 0；报告测试符号缺失 0；计划 checkbox 41/41。检查脚本与原始日志一并保留在上述证据目录。`git diff --check` exit 0。按 `post-verification-check` 重读整份计划：共 41 项，原已勾 35 项、本次据证据新增 6 项、剩余 0 项。

未执行的外部验证：双所模拟能力、D01–D06 全部 NOT_RUN；风险远端字段能力与真实通知可达性同样 NOT_RUN，通知在demo被强制关闭。未知提交不能靠删库/改终态/新循环绕过；恢复原持久授权前由操作员先审查。这些是操作员后续验收范围，不是本次离线任务未完成项。

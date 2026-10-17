# 串行循环对冲验收证据

日期：2026-10-17。范围：串行循环对冲实施与验收。Task 7 组合验收实现基线为 `623b04f9b425855d24f2499d292ee2bde128cd80`；最终全仓验证覆盖代码提交 `672ce94`。

## 环境与边界

沿用实施开始时已核验的工具环境，命令显式选用 Node.js 20.19.4（`PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH`），未变更依赖。所有订单与账户调用均为内存 fake gateway；独立远端账本为 Map，SQLite 位于测试专用临时目录，只有合成环境变量。HTTP 使用 `inject`，没有真实 service listen、真实 credentials、`.env`、业务数据库或任何真实 exchange API 访问。

## 新增组合验收

测试文件：`tests/acceptance/hedge-loop.test.ts`。以下均通过真实 `composeService`、预检、循环服务、协调器、对账器、同连接仓储和监控组合；创建及状态读取经 HTTP inject。正常十轮另经真实 HTTP confirm202，其他受控检查点在真实确认服务返回后主动调用推进，以精确控制故障位置。

| 要求 | 测试符号与独立期望 |
| --- | --- |
| 正常十轮与只读状态 | `one HTTP authorization executes ten serial rounds and GET never advances the loop`：10×1=10，20 个唯一原 client ID；每次追加前全部前轮可靠 HEDGED；GET 不增加网关查询或订单 |
| 实际部分成交与尾轮 | `0.8 actual fill requires an additional tail round`：2−0.8=1.2，接着1和0.2，共3轮；`2.5 total with cap 1 requests 1, 1, 0.5`：1+1+0.5=2.5 |
| 模式、角色、单位 | `${mode} completes with ${spotExchangeId} spot and the other exchange as contract`：三模式×两角色，共6例；合约单位0.001 BTC/张，1000张对应1 BTC；Bitget市价现货以报价币快照核算 |
| 合法报价币超额 | `${mode} counts legal quote-budget excess from actual base fills`：CONCURRENT/SPOT_FIRST；预算1×100=100 USDT，实际1.1×90=99 USDT，余1 USDT，累计1.1 BTC、超额0.1；并发补0.1合约GTC，现货优先补1.1 |
| 尾差与失败 | `untradeable residual stops below the goal without inventing a completed round`：余0.01×100=1 USDT<最小5；`${failure} child stops the loop after full reconciliation and never reactivates`：FAILED/HEDGE_INCOMPLETE两例，停止后重组也不复活 |
| 响应丢失和短暂不可见 | `remote acceptance with lost response and temporarily invisible planned orders recovers only original IDs after process replacement`：远端先保存再抛网络错误；本地planned、查询暂缺；关闭并重组仍查原ID，不生成替代轮或重复提交 |
| 外部成功、本地快照失败 | `remote success followed by local snapshot persistence failure queries the same orders after replacement`：两笔远端单真实进入fake账本，attach失败；重组后只查询同一批ID，累计1 |
| 文件库进程替换 | `file database process replacement preserves ${checkpoint}`：parent-pending、child-executing-without-orders、hedged-child-before-parent-advance、parent-completed；持久快照、原子任务ID及最终订单集合不变 |
| 已关联待确认子任务及提交响应未知 | `next child ${...} survives file replacement`：首轮真实完成，真实追加第二轮；第二轮组合确认的父UPDATE触发真实SQLite ABORT，事务回滚保留原pending子任务及全部子/关联/订单/事件字节；另一例实际提交后丢响应保留原EXECUTING子任务；重组后均只执行原关联一次 |
| 回滚核验失败 | `rollback verification failure poisons the one shared connection and replacement validates intact rows`：关联INSERT失败+回滚SELECT不可用，父子共享仓储拒绝继续；重组后核对5表原始事实及原ID |
| 父诊断失败、子恢复并行 | `failed parent diagnostic persistence does not interrupt original child recovery`：真实远端成功后attach与父diagnostic写失败；父恢复和监控恢复并发，原子任务仍可靠HEDGED，无重发 |
| 异步预检后关停 | `shutdown drains a suspended real preflight and never claims the next child after it returns`：在fake余额返回关口挂起真实预检，关停等待调用退出，返回后不创建新轮、不增加原订单 |
| 原库迁移 | `seeded v3 file migrates atomically with original executed order and event bytes intact`：显式种子v3结构，填入真实fake执行所得策略/订单/事件；末段迁移异常后schema/version/原始行全保留，再正常组合原子升级到v4 |

所有适用案例还核对全部本地client/exchange订单ID与独立远端账本、唯一提交次数、连续轮号、子任务与父循环关联、累计和余量。文件关闭/重新组合是主动进程替换检查点，不声称发送过真实SIGKILL或证明所有操作系统断电场景。种子只用于最后一项旧schema迁移，标题与注释均明确标记；没有直接UPDATE伪造已证明的响应丢失。

## TDD 与故障发现

新增案例首次运行前完成测试。首轮26例中23通过、3项为测试预期或注入位置错误（CONTRACT_FIRST现货第二腿为base GTC、按交易所分组数组不是时间顺序、父UPDATE发生在追加事务已提交之后），已按真实模式和事务边界修正，未将这些错误当作生产RED。

修正后运行同一新验收：26例、25通过、1失败，exit1。有效RED位于rollback案例，投影错误只剩 `TypeError: 错误契约 input 校验失败：期望 仅含已定义字段，实际为 包含 1 个额外字段`，丢失原rollback证据。定位 `src/strategy/hedge-loop-service.ts::storageFailure`：把带message的ErrorDetail传给严格ErrorInput。父代理确认并转交原Task，已由 `623b04f` 修复并完成逐任务复审；本次最终验收原RED转绿（`ok 23`）。关键失败输出摘录保存在 `.superpowers/sdd/task-7-red.log`。其余已经通过的案例如实记为覆盖既有行为，不制造失败。

## 验证命令与状态

| 命令 | 退出状态与关键输出 |
| --- | --- |
| `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm run build` | 最终exit0，`tsc -p tsconfig.json`；随后执行以下两个测试命令 |
| `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm run build && env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test dist/tests/acceptance/hedge-loop.test.js` | 有效RED：exit1，tests26/pass25/fail1；GREEN见最终三文件组合 |
| `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test dist/tests/acceptance/hedge-loop.test.js dist/tests/acceptance/hedge-opening.test.js dist/tests/acceptance/quote-budget.test.js` | exit0，tests92/pass92/fail0/cancelled0/skipped0；完整TAP `.superpowers/sdd/task-7-acceptance.log` |
| `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test dist/tests/strategy/hedge-loop-service.test.js dist/tests/http/hedge-loop-routes.test.js` | exit0，tests89/pass89/fail0/cancelled0/skipped0；fixture影响的focused检查，完整TAP `.superpowers/sdd/task-7-focused.log` |
| `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm run build && env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test --test-name-pattern='rollback verification failure' dist/tests/acceptance/hedge-loop.test.js` | 最后自检将注入错误准确命名为关联INSERT失败，并加强原INSERT错误与rollback读失败均保留的断言；exit0，pass1/skip25/fail0；日志 `.superpowers/sdd/task-7-rollback-final.log` |
| `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test > .superpowers/serial-loop-final-tests.log 2>&1` | 最终审查前父代理在 `d30d5e0` 执行，exit0；tests2161/pass2161/fail0/cancelled0/skipped0/todo0；严格TypeScript构建成功，测试耗时4583ms；日志10875行，未见运行期警告或未处理异常 |
| `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm run build && env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test dist/tests/strategy/hedge-loop-service.test.js dist/tests/acceptance/hedge-loop.test.js dist/tests/http/hedge-loop-ui.test.js` | 最终审查两项修复的完整focused，exit0；tests161/pass161/fail0/skipped0；真实字节冲突、文件库重组、原ID恢复、临时守卫解除及真实HTTP与页面脚本合同均通过 |
| `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm test > .superpowers/serial-loop-final-tests-after-fixes.log 2>&1` | 父代理在修复提交 `672ce94` 执行，exit0；tests2173/pass2173/fail0/cancelled0/skipped0/todo0；严格TypeScript构建成功，测试耗时5248.686333ms；未见运行期警告或未处理异常 |
| 全分支affected-path-review与修复复审 | 首次审查 `8650599..d30d5e0` 发现2项Important；修复 `d30d5e0..672ce94` 复审均关闭，Critical0/Important0/Minor0。逐项定位文件/符号并检查相邻路径；复用且独立核对161项focused和2173项全仓日志 |

Task 7 最初新增26例及审查补充回归均通过；修复后最终全仓2173例通过。最终全路径复审没有未解决发现。

Node 26 的实施前基线有4个既有 `Error.stack` 属性描述符相关失败；本次没有扩大范围修改原错误读取机制。Node 20.19.4 的实施前基线1887/1887、本次最终2173/2173均退出0；不据此宣称Node 26全仓通过。

## 操作说明与人工处理

README、操作员手册和功能清单已同步：一次持续授权、关闭页面与重启继续、每轮重检、固定市场和账户约束、实际基础币累计/超额、尾差和失败处理、无自动重发/重新激活、三个循环接口、v1/v2/v3→v4原子迁移，以及原独立单次流程和停机备份要求。

仍需操作员处理：无法查清的原订单、不可交易尾差、失败或不完整对冲的敞口、账户/市场约束漂移、数据库运行条件异常。不能通过新循环、替代订单或修改数据库终态绕过未决事实。

## Task 7 审查补强 M1

`${failure} child stops the loop after full reconciliation and never reactivates` 的订单总数改用独立期望：FAILED固定2笔市价单，HEDGE_INCOMPLETE固定3笔订单。后者按1−0.6=0.4 BTC核对合约GTC的sell/limit/GTC请求，以及取消快照的requested0.4、filled0、remaining0.4；重组后仍核对原client/exchange ID集合、固定订单总数和父STOPPED终态。

命令 `env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH npm run build && env PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH node --test --test-name-pattern='^(FAILED|HEDGE_INCOMPLETE) child stops' dist/tests/acceptance/hedge-loop.test.js` exit0，pass2/fail0/skip24，无警告；日志 `.superpowers/sdd/task-7-failure-review-fix.log`。新增断言直接通过，证明已有正确行为，不记为生产RED；这些断言也已纳入上述最终全仓2173项验证。

## 最终全路径审查修复

首次全分支审查范围为 `8650599..d30d5e0`，确认 Critical 0 / Important 2 / Minor 0。两项均属于批准合同的实现偏差，已由 `672ce94` 修复：

- `src/strategy/hedge-loop-service.ts::blockStep` 原先把真实持久化完整性拒绝归为可自动恢复的步骤故障。现保留工厂验证通过的 `STORAGE_RECORD_INVALID` / `STORAGE_TRANSITION_REJECTED` 原始分类、对象、证据和原因，持续阻止新授权；已授权的 EXECUTING / WAITING_HEDGE 子任务仍查原订单，普通暂时故障经可靠子任务完成后仍可恢复。
- `public/hedge-loops.js::validatePreflight` 原先用父输入原文匹配后端已规范化的子任务数量，拒绝 `1.000` 等合法输入。现只规范化派生首轮 Q，保留父 T/B 原文冻结、精确有效数字及单次任务的严格身份合同。

I1 行为RED为exit1、pass2/fail4/skip98：真实第二轮 append/confirm raw JSON 字节漂移及执行完整性错误都错误地得到可恢复通用码。I2 行为RED为exit1、pass2/fail3/skip50：真实HTTP创建成功后，尾零和高精度输入在实际defer脚本组合中丢失循环ID。对应修复后focused161/161及父代理全仓2173/2173均退出0。

补充测试同时证明：连续监控与真实临时文件库重新组合后，完整性issue、父版本、关联及原订单不变；原未知订单/GTC仍可查回且不加单；真实账户guard解除可继续；伪造错误对象不能获得可信分类。页面覆盖T2/B1.000、T0.300/B1、高精度尾零的预检、确认和重载，并拒绝实际Q偏差及父输入原文漂移。

修复复审实际追踪 `blockStep → withLoopContext → recordLoopBlock → canResumeParent`、门禁前的原子任务恢复，以及 `validatePreflight → childInput → validatedPreview`、确认与重新加载。结论为Critical0/Important0/Minor0，原两项均关闭；没有要求进一步修改业务代码。

## 一致性核对

以下在最终全仓验证和代码复审后核对，会话授权、已批准spec、完整plan、绑定实现、HTTP/UI和操作说明互相比较；没有用再次运行同一测试替代文档检查。

| 维度 | 核对结果 |
| --- | --- |
| 会话 | ✅ 当前结果符合用户已确认的串行方案、实际配平量口径和worktree实施授权；✅ 没有重新引入被排除的队列/并行/暂停/通知方案；✅ 已重新读取编码规范并遵循交易安全边界 |
| 文档内部 | ✅ spec、plan、验收报告的授权、实施前基线、最终v4和验证阶段清楚区分；✅ T/B/C/R/Q/E、四种父状态及实际量含义一致 |
| 跨文档/代码 | ✅ 实现和七个Task一致；✅ 提交说明对应实际范围；✅ 仓储/服务接口及main、monitor、HTTP、页面调用方一致；三接口响应与前端严格校验对应 |
| 配置 | ✅ 没有新增环境变量或配置项，无需补模板；✅ package.json和锁文件与实施基线相同，各环境沿用原配置。测试明确Node20通过、Node26既有失败，不混淆支持声明与验证结果 |
| 操作说明 | ✅ README、操作员手册、功能清单和实际接口/状态/迁移/恢复一致；npm test和构建已实际执行，启动命令与package脚本核对，未违反安全边界启动真实服务 |

结论：全部通过。失效的未来草案链接改为普通文字引用；不将未批准文档当作实施依据。

## 计划清单与交付

一致性检查后重新读取完整plan并核对全部checkbox。总计50项，检查前已勾选40项，本次按证据补勾10项，剩余0项。Task7组合验收提交 `2edf953`、订单独立期望补强 `d30d5e0` 和最终两项修复 `672ce94` 均已保留；没有用未运行的命令或测试编译错误冒充通过/RED。

文档本地链接检查最终exit0，25处引用均有效；`git diff --check` exit0，无输出；`git diff --exit-code 8650599 -- package.json package-lock.json` exit0，依赖与脚本保持原版本。后续只有本验收记录、授权状态、清单和timing文档更新，继续复用 `672ce94` 的最终2173项验证，无需重复执行相同交易测试。

以下为功能分支完成当时的交付记录；后续用户已授权合并，当前整合结果见[合并验收报告](2026-10-17-serial-hedge-loop-main-integration.md)。

已按 `finishing-a-development-branch` 核实当时为独立worktree中的命名分支：`codex/serial-hedge-loop-20261017`，路径 `/Users/dayong/myspace/myproject/trade-ops/.worktrees/serial-hedge-loop`。按用户既有授权保留本地分支和worktree，不推送或合并；用户修改的 `docs/standards/code-rules.md` 不纳入任务提交，主工作区其他变更保持原样。

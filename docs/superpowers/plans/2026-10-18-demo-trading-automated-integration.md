# 两层自动化集成测试实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: 使用 `executing-plans` 在当前会话逐项实施。用户已授权计划写完后直接执行；不启动子代理。

**Goal:** 提供一键离线集成回归，以及由操作员单独启动、自动执行并独立核账的模拟盘验收。

**Architecture:** 复用现有 demo 应用和 HTTP 预检/确认接口，runner 管理专用子进程、原任务 ID 与报告。专用入口记录最终发送前事实，独立只读观察器读取远端原始字段；缺证据即阻断。

**Tech Stack:** Node >=20（验证固定 20.19.4）、TypeScript、node:test、CCXT 安装包 4.5.68、better-sqlite3、decimal.js、Node 原生文件/进程/HTTP API；不新增依赖。该 CCXT 包内 `ccxt.version` 导出 4.5.67，manifest 记录该导出标识；包与 lockfile 未修改。

## 全局约束

- 依据[已批准设计](../specs/2026-10-18-demo-trading-automated-integration-design.md)、`AGENTS.md`、`docs/standards/code-rules.md`。
- 沿用独立 worktree `.worktrees/demo-trading-integration` 和分支 `feat/demo-trading-integration`。
- 代理仅用合成环境、fake transport/gateway、临时 SQLite；不读取凭证、`.env`、业务库，不访问交易所 API、不发通知。
- 不修改共享 node_modules、不升级 CCXT、不重建原生依赖，不合并、推送或部署。
- 模拟盘命令由操作员执行；不自动撤单、平仓、改模式/杠杆，不续跑中断套件。
- 正常测试保留已知配平持仓；未知订单/超时停止后续授权，保留原 ID 和数据库。

## 文件职责

`src/demo-test/` 内按职责分为配置、证据、原始字段观察、独立核账、进程管理、案例编排与命令入口。测试放 `tests/demo-test/`，fake 子进程放 `tests/support/`。仅在 CCXT 创建工厂增加可注入 transport，普通启动行为不变。操作文档继续使用 `docs/usage/demo-integration-test-guide.md`，证据写入新的验证 report。

## Task 1：独立离线入口与运行配置

**Files:** 修改 `package.json`；新增 `src/demo-test/config.ts`、`src/demo-test/integration-main.ts`、`tests/demo-test/config.test.ts`。

**Interfaces:** `parseDemoTestConfig(value: unknown): DemoTestConfig`；`readDemoTestArguments(args: readonly string[]): string`；`integrationTestFiles(): string[]`。

- [x] 先写配置和聚合测试：拒绝缺 `--execute`、相对配置路径、未知字段、非正数量、端口 3000、无明确短循环/十轮组合；聚合文件必须存在。
  ```ts
  assert.throws(() => readDemoTestArguments(['--config', '/tmp/test.json']), /execute/);
  assert.throws(() => parseDemoTestConfig({}), /symbol/);
  assert.ok(integrationTestFiles().includes('dist/tests/acceptance/hedge-crash-recovery.test.js'));
  ```
- [x] 运行 `npm run build && node --test dist/tests/demo-test/config.test.js`，确认因新增接口尚不存在失败，保存 RED 日志。
- [x] 实现严格白名单配置：symbol、六组合共同基础币量、短循环总量/单轮量、十轮总量/单轮量及所选并发角色、poll/case/suite/shutdown 时限、端口、绝对输出目录；不提供交易数量默认值。新增 `test:integration` 构建后使用显式文件清单运行 node:test；新增 `test:demo` 构建后启动 CLI。
- [x] 运行配置测试及聚合命令，要求 exit 0、fail/skip/cancelled 均 0；审查入口不会隐式读取 `.env`。提交 `feat(testing): add isolated integration entrypoints`。

## Task 2：最终提交证据与原始字段合同

**Files:** 新增 `src/demo-test/evidence.ts`、`tests/demo-test/evidence.test.ts`、`docs/references/demo-test-observation-contract.md`；修改 `src/exchanges/ccxt-exchange-gateway.ts`、`src/exchanges/ccxt-environment.ts`。

**Interfaces:** `createSubmissionTransport(exchangeId, evidencePath, transport): typeof fetch`；`createConfiguredCcxtExchange(exchangeId, env, transport?): CcxtExchangeLike`。证据每条包括 UTC、exchange、method/path、client ID、market、side、数量、订单类型；每次实际 transport 调用分别计数。

- [x] 先写测试：最终签名 POST 的白名单投影、batch 拆分、重试分别计数、缺 client ID/未知方向阻断、落盘失败零发送；GET 不记为提交，秘密不入证据。
  ```ts
  assert.equal(sends, 0); // 证据文件不可写时
  assert.equal(JSON.stringify(facts).includes('synthetic-secret'), false);
  ```
- [x] 运行 `npm run build && node --test dist/tests/demo-test/evidence.test.js` 并保存预期 RED。
- [x] 阅读锁定 SDK 的 bitget/okx 原始订单、fills、balance、position、bills 结构及官方公开文档；记录字段单位、费用符号、分页 cursor、数量换算与允许 GET 路径。仅文档 lookup，不调用交易所 API。新增只读路径必须逐项登记；观察器 GET-only。
- [x] 实现 append+fsync 发送前证据，失败不调用 transport；提取已有客户端工厂以便专用入口注入，继续 sandbox、共享请求预算和禁 create 重试。运行证据与既有 CCXT 环境/协议测试；提交 `feat(testing): persist demo submission evidence before transport`。

## Task 3：独立只读观察与精确核账

**Files:** 新增 `src/demo-test/observer.ts`、`src/demo-test/accounting.ts`、对应 `tests/demo-test/observer.test.ts` 和 `accounting.test.ts`。

**Interfaces:** `DemoObserver.baseline(symbol)`、`observeOrders(local)`（local 含原订单和绑定市场）、`finalize(symbol, since, knownOrderIds)`；`auditCase(local, remote, submissions)` 返回毛成交 S/C、残差与带费用的 fills，缺证据/矛盾时抛错；`auditAccount(baseline, final, fills)` 校验净变化，资金费账单由 final 提供。此处按交付接口同步参数归属，核账范围不变。

- [x] 先写原始字段 fixtures 和手算：现货 1、合约 600 张×0.001、GTC 400 张；部分成交 100 张时残差 0.3、不得通过；全成时残差精确 0。覆盖 Bitget 基础币量与 OKX 张数、手续费负值/返佣、不同费用币、分页边界、重复/缺成交、原 ID/方向不符、额外持仓/订单、缺费用及无法解释净变化。
  ```ts
  assert.equal(result.spotBase, '1');
  assert.equal(result.contractBase, '1');
  assert.equal(result.residualBase, '0');
  ```
- [x] 运行对应测试确认有效 RED；不使用应用对账器构造期望。
- [x] 实现独立 raw 解码和显式分页（上限耗尽、cursor 不前进、冲突重复均阻断）。累计成交必须等于订单远端累计和本地快照；每原角色 POST 恰一次、每策略最多一个 GTC；费用与净资产变化分别核对，不用保证金差额当现货现金流。
- [x] 运行观察/核账及原 acceptance，审查浮点/单位/秘密输出；提交 `feat(testing): independently audit demo exchange facts`。

## Task 4：专用子进程与生命周期

**Files:** 新增 `src/demo-test/child.ts`、`src/demo-test/process.ts`、`tests/demo-test/process.test.ts`、`tests/support/demo-test-child.ts`。

**Interfaces:** `DemoProcess.start()/stop()/restart()/rpc()`；测试子进程调用 `runDemo`，IPC 仅暴露白名单本地事实和只读观察结果。

- [x] 先写实际进程测试：启动/端口占用在联网前失败、正常停机真实 exit、同库重启、父进程退出/IPC 断开停止服务、启动或停机超时非零、子进程错误不含合成秘密。
  ```ts
  assert.equal(child.exitCode, 0);
  assert.equal(restarted.databasePath, first.databasePath);
  ```
- [x] 运行测试确认 RED；fake 子进程使用临时库/账本，不能从 process.env 复制交易凭证。
- [x] 实现专用回环监听预占检查、最小 env 传递、IPC 请求 ID/超时、disconnect 关闭服务、shutdown 超时取真实 kill/exit 证据。子进程独立观察器与应用共享 CCXT 请求预算；普通 `start:demo` 不新增 crash 开关。
- [x] 运行真实 fake 进程测试及既有 demo-main、SIGKILL 测试；提交 `feat(testing): manage isolated demo test process lifecycle`。

## Task 5：自动案例矩阵与停止规则

**Files:** 新增 `src/demo-test/suite.ts`、`tests/demo-test/suite.test.ts`。

**Interfaces:** `runDemoSuite(config, driver, record): Promise<SuiteResult>`；driver 提供回环 HTTP、IPC 事实、restart/stop，测试注入独立 fake 账本。

- [x] 先写矩阵与故障测试：D01、D02 六种、D03 自然 GTC、D04 实际活跃停机后原库恢复、D05 六组 2–3 轮及一组真实十轮、D06；未知确认响应仅 GET 原 ID，GTC 超时不授权后例，D04 未捕获不能 exit 0。
  ```ts
  assert.equal(confirmationsForOriginalId, 1);
  assert.equal(result.cases.find(c => c.id === 'D04')?.status, 'PASS');
  assert.equal(actualBatches.length, 10);
  ```
- [x] 运行 suite 测试确认 RED。
- [x] 实现逐例 preflight→保存原 ID→确认一次→查询→观察/核账。重启前捕获 EXECUTING/WAITING_HEDGE 且真实停止，重启后比较累计提交事实。循环从本地库取全部子任务逐一核账，核对上一轮可靠完成后才有下一轮提交；实际轮数不符即失败。全过程/单例超时不新增授权。
- [x] 运行组合测试，检查 FAIL/BLOCKED 后确认次数不增长；提交 `feat(testing): automate demo acceptance matrix`。

## Task 6：命令、报告与简明手册

**Files:** 新增 `src/demo-test/main.ts`、`src/demo-test/report.ts`、`tests/demo-test/report.test.ts`、`docs/usage/demo-test.example.json`；更新操作手册及设计状态。

**Interfaces:** CLI 只接受绝对配置路径与 `--execute`；每次输出目录通过 exclusive 创建保存 run manifest、JSON/Markdown report、提交事实，成功仅全部必需 PASS；D03 可明确 NOT_RUN。

- [x] 先写测试：各状态与退出码、report 写失败、错误脱敏、全新目录/库、上轮中断锁阻断新运行；缺执行标记在读取配置/凭证前失败。
  ```ts
  assert.equal(exitCode([{ id: 'D04', status: 'NOT_RUN', required: true }]), 1);
  assert.equal(exitCode([{ id: 'D03', status: 'NOT_RUN', required: false }]), 0);
  ```
- [x] 运行 report/CLI 测试确认 RED。
- [x] 实现命令接线、atomic 报告和独占账户别名运行标记。失败/中断保留标记及原 ID，成功释放标记并报告保留持仓；不自动清理未知订单。手册正文仅解释两个命令、一次配置、看报告与异常处理；详细字段折叠。样例数量留空并由校验拒绝，避免默认下单量。
- [x] 用 env -i 跑缺参数/合成缺配置 smoke（发生在客户端构造前）、fake 全链路报告；提交 `feat(testing): deliver automated demo reports and usage`。

## Task 7：完整验证、路径审查与交付

**Files:** 新增 `docs/superpowers/reports/2026-10-18-demo-trading-automated-verification.md`；核对 spec/plan/手册。

- [x] 运行 `env -i PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:/usr/bin:/bin TMPDIR=/tmp npm run test:integration` 和同环境 `npm test`；完整日志保存 `/tmp/trade-ops-automation-evidence/`，记录命令、退出码、测试数量和 SHA256。
- [x] 使用 `affected-path-review` 全分支审查：入口→env→DB→HTTP→提交事实→远端观察→核账→串行下一轮→shutdown/restart；发现缺陷先 RED 再修复，并按影响重跑。
- [x] 使用 `verification-before-completion`、`consistency-check`、`post-verification-check` 核对所有 checkbox、文件链接、命令/配置、状态和实现依据；真实模拟盘明确 NOT_RUN，不冒称联网通过。
- [x] 提交最终证据和操作手册；按 `finishing-a-development-branch` 保留分支与 worktree，不推送、合并、部署。交付两个命令及验证摘要。

执行完成：28 项均已核对。最终离线集成 679 PASS、全仓 2550 PASS；命令、退出码、日志摘要/哈希及主代理路径审查见[交付报告](../reports/2026-10-18-demo-trading-automated-verification.md)。真实模拟盘由操作员单独启动，结果仍为 NOT_RUN。

# 自动集成测试：两条命令

日常跑离线回归；需要检查交易所模拟盘时，再单独启动第二条。**配置完成后，预检、确认、等待、重启和核账都由程序完成，不用逐例点击页面。**

## 1. 离线回归

在本分支 worktree 使用 Node 20.19.4：

```sh
npm run test:integration
```

使用 fake 网关和临时库，不需要交易所 key。`npm test` 仍是全仓离线测试。

## 2. 自动模拟盘测试

首次把 [配置样例](demo-test.example.json) 复制到自己的绝对路径，填写交易对、数量和输出目录。数量故意留空，必须自行选择满足两家精度与最小金额的量。短循环配置 2–3 轮，十轮配置 10 轮；实际轮数也会检查。

在专用 Demo 账户的干净 shell 中注入六项 Demo 凭证和账户别名（详见下方），再运行：

```sh
npm run test:demo -- --config /absolute/demo-test.json --execute
```

程序自动创建独立数据库和本轮目录，依次执行双所预检、六种单次组合、实际活跃任务重启、六组短循环、一组十轮和最终核账。普通 `start:demo` 仍可用于可选页面抽查。

## 3. 看结果

命令结束会打印 `report.md` 路径。所有必需案例 PASS 才退出 0。`D03 NOT_RUN` 表示没有自然遇到持续挂单的 GTC，可接受；**D04 活跃重启未实际覆盖，不能算通过**。

成功会保留已配平的模拟持仓，并在报告中列出数量，不会自动平仓。缺少模拟盘能力、缺费用数据、成交对不上或挂单等太久时会停止后续案例，报告 FAIL/BLOCKED。本次代理只做离线验证，真实模拟盘结果仍是 **NOT_RUN**。

## 4. 异常处理

保留报告、原任务 ID、数据库和订单，不删库或反复重跑。停止本地程序不会撤销远端挂单；先人工查清原单和最终成交，再决定处置。程序不自动追价、撤单、平仓或改账户设置。

中断/未通过会保留账户运行标记，下一次启动会拒绝继续。确认旧进程已退出、全部原单已查清、原授权不会再继续后，才可人工删除错误中指出的那一个标记。两家各一个标记，位置为 `~/.trade-ops/demo-test-locks/`；不要批量删除。账户别名须固定，不能换别名绕过未决运行。本期不自动续跑中断套件。

<details>
<summary>首次设置：环境与配置字段</summary>

用专用模拟账户，验收期间不要运行其他交易程序或人工交易。先自行设置所需双向持仓、保证金和杠杆；测试只读取，不修改。任一家缺现货或永续模拟能力时完整验收会阻断。

打开不继承其他环境的 shell（替换本机 Node 路径）：

```sh
env -i PATH=/absolute/node-v20.19.4/bin:/usr/bin:/bin /bin/zsh -f
```

通过自己的受控秘密注入方式设置以下六项，不把值写进命令历史、报告、配置 JSON 或与代理的对话。需要代理运行模拟盘测试时，由你自己把它们写入仓库外、权限为 `600` 的 `~/.trade-ops/demo.env`；代理只把该文件加载到模拟盘进程，不查看内容，条件见 [AGENTS.md](../../AGENTS.md)：

```text
TRADING_DEMO_BITGET_API_KEY / TRADING_DEMO_BITGET_SECRET / TRADING_DEMO_BITGET_PASSWORD
TRADING_DEMO_OKX_API_KEY / TRADING_DEMO_OKX_SECRET / TRADING_DEMO_OKX_PASSWORD
```

设置非秘密环境：

```sh
export TRADING_ENVIRONMENT=demo
export TRADING_EXCHANGES=bitget,okx
export TRADING_DEMO_BITGET_ACCOUNT_ALIAS=demo-bitget-acceptance-01
export TRADING_DEMO_OKX_ACCOUNT_ALIAS=demo-okx-acceptance-01
```

账户别名支持 1–64 个 ASCII 字母、数字、下划线和短横线；同一账户保持固定别名。程序自行指定新库、回环地址和配置中的端口，关闭资金费率采集、风险后台和真实通知，不加载 dotenv。CCXT 固定 4.5.68，不在测试时升级依赖。

| JSON 字段 | 填写方式 |
| --- | --- |
| `symbol` | 两家共同支持的 `BASE/USDT` |
| `baseQuantity` | 每种单次组合请求的基础币量，正十进制字符串 |
| `shortLoop` | `batchBaseQuantity` 为每轮量；`totalBaseQuantity` 为其 2–3 倍 |
| `tenLoop` | 总量为单轮量的 10 倍；`spotExchangeId` 选 `bitget` 或 `okx`，模式为并发 |
| `pollMs` | 查询间隔，正整数毫秒 |
| `caseTimeoutMs` / `suiteTimeoutMs` | 单例/全套时限，毫秒 |
| `shutdownTimeoutMs` | 启动、IPC 和停机等待时限，毫秒；超时会取强制退出证据并判未通过 |
| `port` | 独立端口，不能为 3000；不要同时启动其他服务占用它 |
| `outputDirectory` | 报告与新库的绝对目录；不要填业务数据目录 |

市价预计金额不是成交金额硬上限。Bitget 现货首单是 FOK 限价单，按基础币数量成交，最高买价受 `TRADING_BITGET_SPOT_PROTECTION_PERCENT` 限制；未能全部成交时为零成交，`SPOT_FIRST` 用例会失败，`CONCURRENT` 用例会等待现货 GTC。循环按实际成交累计，实际不足或超过规定轮数会判未通过。

</details>

<details>
<summary>报告文件与核账口径</summary>

每轮目录包含 `manifest.json`（版本、参数和账户别名）、`report.md` / `report.json`、`events.jsonl`（预检、原 ID、查询、独立核账及退出证据）、`submissions.jsonl`（最终发送前 POST 白名单事实）、`demo.sqlite`（仅本轮数据库）。均不包含凭证或签名。

程序读取原始订单与所有成交页，独立计算现货毛成交 S 和合约基础币成交 C，要求 S−C 精确为 0。手续费、资金费、现金与持仓净变化另外核对；不把未实现盈亏或可用保证金当作现金流。缺证据即阻断，发送前事实不代表交易所已经收到。

三模式为并发、合约先、现货先；每种模式各覆盖 Bitget 现货/OKX 合约和 OKX 现货/Bitget 合约。原 GTC 只允许一笔，挂着就等原单；未知提交不能重新创建任务。十轮案例核对全部子任务，前一轮可靠完成后才有下一轮。

依据：[自动化验证报告](../superpowers/reports/2026-10-18-demo-trading-automated-verification.md)、[自动化设计](../superpowers/specs/2026-10-18-demo-trading-automated-integration-design.md)、[原始字段合同](../references/demo-test-observation-contract.md)。安装包固定 CCXT 4.5.68，其内部 `ccxt.version` 导出 4.5.67，manifest 如实记录该导出标识。

</details>

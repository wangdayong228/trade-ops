# Trade Ops Codex 与 Cursor 指令

本文记录本项目的约束。

## 代码规范与审查证据

- 设计、实现和审查必须遵循 [docs/standards/code-rules.md](docs/standards/code-rules.md)。
- 涉及下单、对账、资金或数据库结构的行为改动，先说明方案和取舍，经用户同意后再实现。
- 审查结论须定位到文件和符号；验证结果须列出命令、退出状态和关键输出。

## 交易安全边界

真实盘严格禁止，模拟盘按下述条件允许。无法确认是模拟盘时，一律按真实盘处理。

### 真实盘：严格禁止

- 绝不读取、打印、复制或推断真实 credentials，绝不使用仓库中的真实 `.env`。
- 绝不调用任何真实 exchange API，包括 public market-data endpoints。
- 绝不在真实账户 submit 或 cancel orders、更改 account mode 或 leverage。
- 绝不使用真实业务 SQLite database。
- 绝不以 `TRADING_ENVIRONMENT=production` 或缺省值启动会访问交易所的进程；缺省值就是 production。

### 模拟盘：允许，须同时满足

- 只走项目的模拟盘入口：`npm run start:demo`、`npm run test:demo`，或 `src/demo-test/` 中复用同一套环境解析和请求检查的脚本。两种环境共用域名，不得用 `curl`、独立 CCXT 客户端或其他方式直接访问交易所。
- 每个请求都必须经过 `src/exchanges/ccxt-environment.ts` 的 `assertCcxtRequestEnvironment`。不得绕过或放宽该检查；增加白名单接口（包括撤单和更改账户设置）须先经用户同意。
- 只使用用户提供的模拟盘专用 key，变量名为 `TRADING_DEMO_*`，由用户自己写入仓库外的 `~/.trade-ops/demo.env`。只可把该文件加载到模拟盘子进程的环境，不得查看、打印或复制其内容，也不得把值写进命令、日志、报告、提交或对话。
- 使用独立的模拟盘 SQLite database，不得指向业务库。
- 下单前说明交易对、数量和预计订单；结束后如实报告成交、未结挂单和遗留持仓。
- 出现环境检查失败、账户不符或订单状态不明时立即停止，不重复下单，不删除 `~/.trade-ops/demo-test-locks/` 中的标记。

### 通用

- `npm test`、`npm run test:integration` 和其他离线检查必须使用 fake gateways、临时或 in-memory SQLite、临时 environment values，以及发生在 exchange access 之前的 failure conditions。
- 可以访问公开官方文档，但 documentation lookup 不得变成 exchange API probe。
- 任何可能越过该边界的命令必须立即停止。

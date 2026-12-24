# Trade Ops Codex 与 Cursor 指令

本文记录本项目的约束。

## 代码规范与审查证据

- 设计、实现和审查必须遵循 [docs/standards/code-rules.md](docs/standards/code-rules.md)。
- 涉及下单、对账、资金或数据库结构的行为改动，先说明方案和取舍，经用户同意后再实现。
- 审查结论须定位到文件和符号；验证结果须列出命令、退出状态和关键输出。

## 交易安全边界

- 绝不读取、打印、复制或推断真实 credentials。
- 绝不使用仓库中的真实 `.env`。
- 绝不调用任何真实 exchange API，包括 public market-data endpoints。
- 绝不 submit 或 cancel orders、更改 account mode 或 leverage，或使用真实业务 SQLite database。
- tests 和 process checks 必须使用 fake gateways、临时或 in-memory SQLite、临时 environment values，以及发生在 exchange access 之前的 failure conditions。
- 可以访问公开官方文档，但 documentation lookup 不得变成 exchange API probe。
- 任何可能越过该边界的命令必须立即停止。

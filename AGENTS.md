# Trade Ops Codex 与 Cursor 指令

全局行为与工作流遵循 `global-conventions` 及适用 skills；本文仅补充项目约束。

## 子代理模型

- 创建子代理时必须显式指定当前主代理使用的模型，并在启动后核验实际会话模型；不得把省略 `model` 参数视为继承保证。
- 不得自行切换或降级模型。若工具无法显式指定，或实际模型与指定模型不一致，停止该子代理，由主代理接手。

## 代码规范与审查证据

- 设计、实现和审查必须遵循 [docs/standards/code-rules.md](docs/standards/code-rules.md)。
- 审查结论须定位到文件和符号；验证结果须列出命令、退出状态和关键输出。

## 交易安全边界

- 绝不读取、打印、复制或推断真实 credentials。
- 绝不使用仓库中的真实 `.env`。
- 绝不调用任何真实 exchange API，包括 public market-data endpoints。
- 绝不 submit 或 cancel orders、更改 account mode 或 leverage，或使用真实业务 SQLite database。
- tests 和 process checks 必须使用 fake gateways、临时或 in-memory SQLite、临时 environment values，以及发生在 exchange access 之前的 failure conditions。
- 可以访问公开官方文档，但 documentation lookup 不得变成 exchange API probe。
- 任何可能越过该边界的命令必须立即停止。

## 文档职责与实现依据

- `docs/superpowers/` 同时保存历史决策、当前设计和未来设计，文件不因位于该目录就自动生效。
- 实现的目标行为、范围、边界和验收标准，以本任务适用且已批准的 spec 和 plan 为准；纯机械改动仅按适用 skill 的明确例外处理。若适用范围、批准状态或文档关系不明确，先完成范围裁决再实现。
- 需求变更时同步相关 spec 和 plan，明确新决策、适用范围及被替代或失效的旧结论。

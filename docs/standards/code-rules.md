# Code Rules

1. **先检查，再执行**：入口按固定顺序 fail-fast；必要条件全部通过后才执行。只读入口仅在检查能提高错误准确性时检查。

   > 示例：合约预检先检查持仓模式；实际为 `one-way` 时立即返回，仅为 `hedged` 时继续。

2. **错误必须精确**：错误信息、失败证据和敏感信息处理遵循 `fail-fast-with-evidence` skill。

   > 示例：`OKX BTC/USDT 持仓模式检查失败：期望 hedged，实际 one-way。` 不得只返回 `invalid account settings`。

3. **HTTP 错误日志**：必须包含请求的 method、path、query 和 body；敏感信息按第 2 条处理。

   示例请求上下文片段（`url` 同时包含 path 和 query，其余日志字段省略）：

   ```json
   {
     "httpRequest": {
       "method": "POST",
       "url": "/api/hedges/example/confirm?source=ui",
       "body": { "riskAcknowledged": true }
     }
   }
   ```

4. **对冲必须完全对账**：对账是重中之重。凡会推进对冲状态的路径（协调器执行/续跑、订单监控、重启恢复），在进入 `HEDGED`、`FAILED`、`HEDGE_INCOMPLETE` 或决定补 GTC 之前，必须完成完全对账：本地策略状态、本地订单与交易所快照在角色、数量、状态上一致，并核对两腿成交量、对残差给出唯一解释（已对冲 / 需补 GTC / 明确失败）。不得在对账未完成时宣称对冲完成或结束任务。

   > 示例：并发开仓两笔市价单均已查回且确认终态，现货成交 `1`、合约成交 `0.6` 时，须先完成完全对账；确认尚无补单，且 `0.4` 的补单满足合约市场精度、最小数量及名义金额等下单约束后，再对合约补 GTC。不得直接标为 `HEDGED`，也不得在未查回两腿订单时标为 `FAILED`。

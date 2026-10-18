# 模拟盘自动核账字段合同

绑定版本：CCXT 安装包 **4.5.68**（包内 `ccxt.version` 导出标识为 **4.5.67**，未改依赖）；只使用 Bitget classic v2、OKX v5，UTA、反向合约及非 USDT 结算不在本期范围。代理仅阅读源码和官方文档，未探测 API。

| 来源 | 身份、数量与费用 | 完整性 |
| --- | --- | --- |
| Bitget spot `orderInfo` / `fills` | `orderId/clientOid/symbol/side/orderType`；订单 `baseVolume` 为累计基础币；fill `size` 为基础币，`amount` 为报价币；`feeDetail.feeCoin/totalFee` 为带符号净变化 | `tradeId` 去重，`idLessThan` 翻页；按原订单过滤；fill 合计与订单累计精确相等 |
| Bitget mix `detail` / `fills` | `baseVolume` 为基础币（不是张数），`quoteVolume` 为报价币；fill 的 `feeDetail` 为数组，逐币记账 | `data.fillList/endId`，`idLessThan`；不得再次乘 contractSize |
| OKX `trade/order` / `fills-history` | `ordId/clOrdId/instId/side/ordType`；订单 `accFillSz` 为累计、fill `fillSz` 为单笔；现货为基础币，swap 为张数×市场 `contractSize`；`fillPx` 折算报价币；`feeCcy/fee` 负为扣费、正为返佣 | `billId` 是分页 cursor；fill ID 按市场/订单/tradeId 去重，`after` 向旧页；不能只读取一页 |
| Bitget spot assets | `available + frozen + locked`，每币总量，缺行仅在完整资产响应中解释为 0 | 非负且所有字段存在 |
| Bitget mix accounts | USDT `accountEquity - unrealizedPL` 为现金；不使用 available 推导现金变化 | 单 USDT 行、必需字段存在；coupon 非零阻断 |
| OKX account balance | 每币 `cashBal` 为现金；`eq` 含未实现盈亏，不当现金；`upl` 单独记证据 | 必须读取完整 details；隔离保证金变化无法解释时阻断 |
| positions | Bitget `total` 为基础币，OKX `pos` 为张数×contractSize；short 与 long 分开 | 不得抵消多空后隐去额外仓位 |
| funding bills | Bitget mix `businessType=contract_settle_fee` 的 `amount`；OKX account bills `subType=173/174` 的 `balChg` | 全页读取且去重；除本轮交易/资金费外的流水阻断；缺证据不当 0 |

发送前证据只投影最终 create POST 的 method/path、client ID、market ID、side、size/sz、price、type 与 position side。Bitget spot 市价买入的 size 是 USDT 预算；其余 Bitget 为基础币；OKX swap 是张数。每次 transport 调用独立记录，不能以一条日志证明交易所已收到。

核账公式：毛成交 `S = Σspot fill base`、`C = Σswap fill base`，`S-C=0`；现货基础币净变化为毛买量加该币带符号费用，USDT 为负成交报价币加 USDT 费用；swap USDT 现金变化为费用加资金费，新增 short 为毛合约基础币。逐钱包核对，OKX 共享现货/合约现金钱包合并，Bitget 分钱包；其他费用币也须核对。所有等式使用 Decimal 精确比较，不设浮点容差。

公开依据：

- [Bitget fills](https://www.bitget.com/api-doc/spot/trade/Get-Fills)、[mix fills](https://www.bitget.com/api-doc/contract/trade/Get-Order-Fills)。旧链接已重定向；实际核对[现货目录](https://www.bitget.com/docs/catalog/classic-spot-trade/classic-spot-trade#get-fills)及[合约目录](https://www.bitget.com/docs/catalog/classic-contract-trade/classic-contract-trade#get-order-fill-details)中的基础币量、费用及分页合同，并与锁定 SDK `bitget.js` 的 `parseTrade/fetchMyTrades/parseOrder/fetchLedger/fetchBalance/fetchPositions` 示例及实际原始响应严格验证。
- [OKX v5 官方文档](https://www.okx.com/docs-v5/en/)：Get balance、Get positions、Get order details、Get transaction details、Get bills details。`cashBal`、`accFillSz/fillSz` 单位和费用符号已核对。
- 锁定 SDK `okx.js`：`parseTrade/fetchMyTrades/fetchOrder/fetchBalance/fetchPositions`，观察器不调用应用 gateway 的归一化或对账函数。

任何原始字段、分页、费用或账户口径与本合同不符均 BLOCKED；不从名字猜测、不回退到应用计算值。

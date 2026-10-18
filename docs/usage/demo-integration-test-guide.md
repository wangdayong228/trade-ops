# 模拟盘接入与操作员验收手册

本手册用于操作员在专用 Bitget 经典模拟盘和 OKX 模拟盘执行联网验收。开发代理只完成离线验证；本文件全部 D 系列和能力门禁初始为 **NOT_RUN**。离线通过不代表模拟盘通过。依据：[设计](../superpowers/specs/2026-10-18-demo-trading-integration-test-design.md)、[离线证据](../superpowers/reports/2026-10-18-demo-trading-offline-verification.md)。

## 1. 准备与隔离

- 使用 Node 20.19.4、锁定 CCXT 4.5.68 和已构建代码；不在验收时升级依赖。记录 `node --version`、`npm --version`、代码 commit 和 UTC 时间。
- 操作员自行创建、保管两家的专用 Demo key，不上传给代理、不写入报告；权限限于需要的查询/模拟交易，关闭提现。先在官方文档确认当前 Demo 资格和接口支持。
- 专用账户不得有其他机器人或人工交易干扰；记录初始余额、持仓和挂单。服务只运行一个进程，使用新建的专用空 SQLite、独立端口和日志目录；不得复制正式库。
- `.env.demo.example` 仅是字段说明，不会自动加载；`start:demo` 不读取任何 dotenv。普通 `npm start` 是 production 入口，不用于本验收。
- demo 必须设置 `TRADING_ENVIRONMENT=demo`、绝对 `TRADING_DATABASE_PATH`、非 3000 的规范端口，以及两家账户别名。别名仅允许 1–64 个 ASCII 字母、数字、下划线、短横线；它是本地声明，不证明 key 属于哪个远端账户。换账户必须换别名并建新库。
- 数据库首次初始化后绑定 demo 与两个别名；不匹配、损坏、未知版本、非空未绑定或争库均阻断启动。失败遗留的非空未绑定库保留诊断，另建空测试库，不手动补绑定表。

先启动一个无继承配置的专用 shell（下列绝对路径按本机安装替换，不执行真实业务入口）：

```sh
env -i PATH=/absolute/node-v20.19.4/bin:/usr/bin:/bin /bin/zsh -f
```

在该 shell 内进入交付 worktree，使用自己的受控秘密注入方式设置以下六个环境变量。不要把值放进 shell 历史、命令输出、截图或共享文件：

```text
TRADING_DEMO_BITGET_API_KEY / TRADING_DEMO_BITGET_SECRET / TRADING_DEMO_BITGET_PASSWORD
TRADING_DEMO_OKX_API_KEY / TRADING_DEMO_OKX_SECRET / TRADING_DEMO_OKX_PASSWORD
```

配置非秘密字段并启动（替换 `/absolute/demo-run` 为专用的新目录；此段仅由操作员在授权联网验收时执行）：

```sh
mkdir -p /absolute/demo-run/state /absolute/demo-run/logs
export TRADING_ENVIRONMENT=demo
export TRADING_EXCHANGES=bitget,okx
export TRADING_DATABASE_PATH=/absolute/demo-run/state/demo.sqlite
export TRADING_DEMO_BITGET_ACCOUNT_ALIAS=demo-bitget-acceptance-01
export TRADING_DEMO_OKX_ACCOUNT_ALIAS=demo-okx-acceptance-01
export HOST=127.0.0.1
export PORT=3100
export TRADING_POSITION_RISK_ENABLED=false
npm run build
npm run start:demo > /absolute/demo-run/logs/service.log 2>&1
```

入口为 `http://127.0.0.1:3100/`；监控 `/hedges.html`、状态 `/status.html`、风险 `/position-risk.html`。不要暴露到局域网或公网。启动日志包含环境与可脱敏别名。四页必须显示“模拟盘”、正确别名、“资金费率采集已关闭”“外部通知已关闭”；环境未知时停止授权并检查进程。只读 `GET /api/runtime-environment` 公开这四类字段，不公开路径、凭证或错误栈。

后台网络范围：交易/原 ID 查单由专用 demo CCXT 客户端执行；资金费率来源及调度器强制关闭，状态为 `DISABLED`、发现状态仍为 `NEVER`；外部通知发送器不构造，持久 outbox 不会外发；风险默认关闭。只读风险专项只有显式 `TRADING_POSITION_RISK_ENABLED=true` 才构造 demo 来源，使用同环境与别名。正式凭证、钉钉、代理、`NODE_OPTIONS` 等不进入应用的 demo 配置白名单；Node 自身启动前的选项须由上述干净 shell 隔离。

模拟盘可能与正式盘共用域名。页面标签、key 名、域名或一次成功响应都不是完整隔离证明：同时需要离线最终请求头证据、专用 key 和交易所模拟界面核对。公共时间/市场接口提供公共元数据，不能称为模拟资金或模拟撮合证据。接口缺失不得改用正式盘。

## 2. 双所能力门禁

每格填 PASS / FAIL / BLOCKED / NOT_RUN 及证据路径；缺任一角色必需能力则相关组合不能开始。先核对官方文档，再只在专用模拟账户按本手册验证；不通过试探正式 API 判断环境。首次订单产生前已有离线原 ID 查询协议证据；随后随 D02 同时验证未结及已结原单查询。

| 能力 | Bitget 经典模拟盘 | OKX 模拟盘 | 证据与放行要求 |
| --- | --- | --- | --- |
| USDT 现货买入、余额、订单查询 | NOT_RUN | NOT_RUN | 双角色必需；不得从合约可用推断现货可用 |
| 线性 USDT 永续、双向持仓、空头设置及杠杆读取 | NOT_RUN | NOT_RUN | 服务只预检，不替操作员修改设置 |
| 共同市场、精度、最小数量/金额、contractSize | NOT_RUN | NOT_RUN | 同基础币；BTC/USDT 不支持时重选共同市场 |
| 市价与 GTC、按原 client/exchange ID 查询未结及已结订单 | NOT_RUN | NOT_RUN | 回执与查询分别核验，恢复查询不可靠即阻断 |
| 持仓、保证金池、ADL 来源（风险专项） | NOT_RUN | NOT_RUN | 缺字段/空响应不表示低风险 |

若某家不支持现货，可记录已通过的子组合；完整双角色验收仍为 BLOCKED。禁止一腿正式、一腿模拟。

## 3. D01–D06 逐例执行表

每例独立保存第 4 节模板。选择高于共同最小数量/金额、满足精度的最小实用量；**离线案例的 1 BTC 不是建议下单量**。量、预算和最大可能持仓须由操作员确认，报价币买入可能合法超额。一次只跑一例，前例未完成/收尾不开始下一例。

D01：先在首页预检，核对账户模式、市场、余额及初始订单；与两家模拟界面相符且没有新订单才放行 D02。D02：检查预检有效量/预算/风险后明确确认一次；立即保存原任务及每单 ID，沿原任务监控。并发是两市价，等量成交不需 GTC；顺序模式是一市价加对侧一 GTC。`WAITING_HEDGE` 不是成功，`HEDGED` 还需适用完整对账及独立核账。

| 案例 | 模式/现货所/合约所 | 数量与检查点 | 初始结果 | 证据 |
| --- | --- | --- | --- | --- |
| D01 | 双所只读核对 | 设置、共同市场、余额、初始挂单；未新增订单 | NOT_RUN | 待填 |
| D02-1 | CONCURRENT / Bitget / OKX | 一次确认，实际成交与 GTC（如需） | NOT_RUN | 待填 |
| D02-2 | SPOT_FIRST / Bitget / OKX | 现货市价 + 一笔合约 GTC | NOT_RUN | 待填 |
| D02-3 | CONTRACT_FIRST / Bitget / OKX | 合约市价 + 一笔现货 GTC | NOT_RUN | 待填 |
| D02-4 | CONCURRENT / OKX / Bitget | 一次确认，实际成交与 GTC（如需） | NOT_RUN | 待填 |
| D02-5 | SPOT_FIRST / OKX / Bitget | 现货市价 + 一笔合约 GTC | NOT_RUN | 待填 |
| D02-6 | CONTRACT_FIRST / OKX / Bitget | 合约市价 + 一笔现货 GTC | NOT_RUN | 待填 |
| D03 | 自然未成/部分 GTC | 刷新与加载原任务；ID/提交次数不增 | NOT_RUN | 未自然出现时保留未覆盖 |
| D04 | 至少一例活跃单次 | EXECUTING/WAITING_HEDGE 时正常停机，旧进程退出后用原库重启 | NOT_RUN | 原 ID 全保留，不重发 |
| D05-1 | CONCURRENT / Bitget / OKX | 先 2–3 轮，逐轮核账 | NOT_RUN | 待填 |
| D05-2 | SPOT_FIRST / Bitget / OKX | 先 2–3 轮，逐轮核账 | NOT_RUN | 待填 |
| D05-3 | CONTRACT_FIRST / Bitget / OKX | 先 2–3 轮，逐轮核账 | NOT_RUN | 待填 |
| D05-4 | CONCURRENT / OKX / Bitget | 先 2–3 轮，逐轮核账 | NOT_RUN | 待填 |
| D05-5 | SPOT_FIRST / OKX / Bitget | 先 2–3 轮，逐轮核账 | NOT_RUN | 待填 |
| D05-6 | CONTRACT_FIRST / OKX / Bitget | 先 2–3 轮，逐轮核账 | NOT_RUN | 待填 |
| D05-10 | 选已通过的并发双所组合 | 六组短循环全部通过后跑 10 轮 | NOT_RUN | 保存每轮独立证据 |
| D06 | 每阶段及整体验收收尾 | 全部原单、挂单、成交、持仓和残差可解释 | NOT_RUN | 待填 |

D03 仅自然观察；未出现部分成交不能凑结果，其确定性保证见 O02/O04/O07/O14。D04 必须捕获至少一次真正活跃任务；只重启已完成任务不算通过。停机后原单可能继续成交，重启仍沿原库查原 ID。

D05 确认一次即授权后续轮次自动执行，没有暂停按钮。前轮未可靠 HEDGED 时必须留在原轮。按实际配平量计算累计/尾轮；不能仅用输入量乘轮数。GTC 因跨所价差长期不成交时继续等待原单，不能改价追单、换单或手改完成。人工补仓不能计为系统自动成功。

## 4. 三方独立核账模板

每例比较：应用任务与适用完整对账报告；脱敏本地订单和提交事实；两所模拟 UI 订单/成交。两份应用计算字段互相比较不算独立证据。只用字段白名单，不保存签名头、私有完整请求/响应、凭证或带签名 URL。

| 项目 | 每例填写内容 |
| --- | --- |
| 身份 | 案例 ID、操作员、UTC 起止、代码 commit、Node/CCXT 版本 |
| 隔离 | environment、两所账户别名、专用库标识（不交凭证）、初始挂单/持仓/余额 |
| 输入 | 模式、两所角色、交易对、目标/有效基础币量、报价币预算、价格、精度、contractSize |
| 原 ID | 父循环/轮次/子任务 ID；各角色原 client ID 与 exchange ID |
| 提交事实 | 每角色提交尝试次数、请求方向/类型/量；恢复查询次数另列，不当成重发 |
| 成交事实 | 每单最终状态、累计毛成交、合约张数与绑定 contractSize、GTC 部分/全部成交 |
| 独立手算 | S=本任务现货累计基础币；C=各合约累计张数×绑定 contractSize；S-C 精确残差，含原 GTC，不重复累加快照 |
| 费用/净变化 | 各手续费币种/数量、前后余额与持仓净变化、已有仓位/资金费/人工处置差异 |
| 恢复与串行 | 故障确实触发的检查点、重启前后 ID 集合、前轮 HEDGED 与后轮创建的可靠顺序 |
| 比较/结论 | 三方证据路径、S/C/残差预期与实际、差异解释；PASS/FAIL/BLOCKED/NOT_RUN |
| 残差处置 | 未决订单与敞口、操作员动作、最终重核、数据库/日志归档标识 |

完成要求 S-C 精确零；不得用容差、舍入或目标量替代成交事实。`closed` 可能只成交部分量。例：S=1、合约 600×0.001=0.6，仅原 GTC 400 张；GTC 累计 100 张时 C=0.7、残差0.3，不再补300张；原400张全部成交且完全对账后才配平。反向残差对应买现货0.4。

HEDGED 忽略手续费，表示本任务毛成交配平。比如现货毛成交1、手续费0.001 BTC，则净到账0.999；须独立解释，不改变配平规则。交易所 UI 只有一条订单不能证明只尝试发送一次，须结合本地发送事实和离线独立账本；证据不足不得自行推定。

## 5. 故障停止与收尾

发现重复提交/替代 GTC、不明订单、错误方向/单位、未可靠对账即终态/开下一轮、正式环境出现测试订单或隔离不一致，立即停止验收；不能用后续成功抵消。

1. 停止新增授权。此操作不等于已授权循环停止；需要阻止后续本地提交时，先正常停止服务并确认旧进程完整退出。
2. 停机不等于撤单，也不消除在途不确定请求。操作员在两家模拟界面沿**全部原 ID**查清订单；原单查不到仍为未知，不新建循环绕过。
3. 必要时由操作员自行处理挂单并等待确认。撤单与成交可能竞争，必须再次核对最终成交后再决定已知残差处置，不能见残差立即反向下单。
4. 人工交易单独标记，不算系统订单或自动成功。重新手算 S、C、S-C、费用和净变化；保留未知/未解释差异为 BLOCKED。
5. 保留原测试库及日志，不删库、改终态、修改绑定或重建任务逃避未知。人工处置后，恢复原持久授权前先审查它是否仍会推进；系统不会自动核验人工处置已完成。
6. 原事实未查清前，不在同账户开始下一例。

## 6. 风险、通知与放行

风险专项只核对正常可提供字段、单位、账户与页面，不人为拉高杠杆、耗尽保证金制造强平/ADL。Bitget 全仓本期不启用账户级 crossedRiskRate 数值报警；OKX 共享保证金池不复制为逐交易对独立账户风险。字段缺失标能力缺口，不能当零风险。边界、陈旧、缺口、升级/恢复由合成数据证明，见离线报告。

demo 外部通知强制关闭，本次没有发送真实群消息。通知可达性需另行明确授权，在专用测试群验收；对冲通过不代表风险专项或真实通知通过。

完整模拟盘放行需要：双所角色必需能力全部 PASS；O01–O15 适用路径离线证据齐备且全仓测试通过；D01、六例 D02、至少一次 D04、六组 D05 短循环和一组十轮、D06 全部 PASS；D03 未自然发生的条件覆盖明示 NOT_RUN；全部原 ID、提交事实、成交、费用、净变化及残差可解释，无依赖人工补仓才宣称的系统成功。只覆盖记录版本、市场、账户模式和场景，不扩大到正式资金保证。

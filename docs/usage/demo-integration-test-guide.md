# 模拟盘操作手册

**当前进度：离线测试已通过；交易所模拟盘验收尚未执行（NOT_RUN）。** 以下联网操作由操作员执行。依据：[设计](../superpowers/specs/2026-10-18-demo-trading-integration-test-design.md)、[离线报告](../superpowers/reports/2026-10-18-demo-trading-offline-verification.md)。

## 1. 准备

准备两家的专用 Demo key、独立端口和一个新建空数据库。key 自行保管，不交给代理；不使用正式 key、正式库或真实 `.env`。先确认两家模拟盘都支持所需现货和永续功能，缺能力的组合先停下。

## 2. 启动

按下方「启动配置」在干净 shell 中执行 `npm run start:demo`，然后打开 **http://127.0.0.1:3100/**。

首页、监控页、状态页和风险页应显示「模拟盘」、正确账户别名，以及「资金费率采集已关闭」「外部通知已关闭」。显示不符或环境未知时停止授权。还须到两家模拟界面核对账户与订单，页面标签本身不能证明隔离。

## 3. 验收

按顺序操作：**只读预检 → 六种单次组合 → 至少一次活跃任务重启 → 六组短循环 → 一组十轮 → 收尾**。完整清单见下方附录；一次只做一例。

每例保存原任务和订单 ID，比较应用记录、本地提交记录与两家模拟界面的实际成交。两腿基础币毛成交必须精确配平，手续费和净变化另记。`WAITING_HEDGE` 表示仍在等待；GTC 是持续挂着的限价单，未成交就继续等原单，不能反复补单。

**循环确认一次会自动执行后续轮次，没有暂停按钮。** 前轮未可靠完成时不能开下一轮；人工补仓不算系统自动成功。

## 4. 遇到异常

出现重复单、未知订单、数量不符或环境不符时，立即停止验收：

1. 停止新增授权；需要阻止后续本地提交时，停止服务并确认旧进程退出。
2. 停服务不会撤单。沿全部原 ID 查清订单；人工撤单后再核对最终成交，避免撤单与成交竞争。
3. 保留库和日志，不删库、改终态或新建循环绕过未知；人工处置单独记录，恢复原循环授权前先审查它是否还会继续执行。

未查清的案例记为 BLOCKED，同账户先不要做下一例。

---

<details>
<summary>启动配置：首次运行时展开</summary>

使用 Node 20.19.4 和锁定的 CCXT 4.5.68，不在验收时升级依赖。在交付 worktree 中打开干净 shell，将 Node 路径替换为本机安装路径：

```sh
env -i PATH=/absolute/node-v20.19.4/bin:/usr/bin:/bin /bin/zsh -f
```

在该 shell 内，通过自己的受控秘密注入方式设置以下六项；不要把值写入历史、输出、截图或共享文件：

```text
TRADING_DEMO_BITGET_API_KEY / TRADING_DEMO_BITGET_SECRET / TRADING_DEMO_BITGET_PASSWORD
TRADING_DEMO_OKX_API_KEY / TRADING_DEMO_OKX_SECRET / TRADING_DEMO_OKX_PASSWORD
```

再配置非秘密字段并启动。将 `/absolute/demo-run` 替换为专用的新目录：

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

- 使用专用模拟账户，权限限查询和模拟交易、关闭提现；验收期间不要让其他机器人或人工交易干扰。
- `start:demo` 不加载 dotenv；`.env.demo.example` 仅供查字段。普通 `npm start` 是 production 入口。
- 库路径必须绝对、无首尾空白，端口不能是 3000。仅运行一个进程，保持回环访问，不对外暴露。
- 别名允许 1–64 个 ASCII 字母、数字、下划线、短横线，只是本地声明。换账户时换别名并建新库。库绑定不匹配、损坏或非空未绑定时会拒绝启动；保留故障库，不手动补绑定。
- 监控 `/hedges.html`、状态 `/status.html`、风险 `/position-risk.html`；`GET /api/runtime-environment` 只提供非秘密环境信息。
- demo 关闭资金费率采集和外部通知，风险默认关闭。正式凭证、钉钉、代理及 `NODE_OPTIONS` 不进入 demo 配置；Node 启动本身由干净 shell 隔离。

</details>

<details>
<summary>完整验收清单：逐例执行时展开</summary>

先核对官方文档与模拟账户资格。模拟盘可与正式盘共域名；结合专用 key、离线请求头证据及模拟界面确认环境，不用正式盘补缺口。公共行情只提供元数据。

| 必需能力 | Bitget | OKX |
| --- | --- | --- |
| USDT 现货买入、余额与订单查询 | NOT_RUN | NOT_RUN |
| 线性 USDT 永续、双向持仓、空头设置与杠杆读取 | NOT_RUN | NOT_RUN |
| 共同基础币市场、精度、最小数量/金额、contractSize | NOT_RUN | NOT_RUN |
| 市价、GTC、按原 client/exchange ID 查询未结及已结单 | NOT_RUN | NOT_RUN |
| 持仓、保证金池与 ADL 来源（风险专项） | NOT_RUN | NOT_RUN |

服务只预检，不修改账户设置。首次订单前已有离线查询协议证据，随后随 D02 验证原单查询。某家不支持现货时完整双角色验收为 BLOCKED；可单列已通过子组合。

| 阶段 | 怎么做 | 初始结果 |
| --- | --- | --- |
| D01 预检 | 核对设置、市场、初始余额/持仓/挂单，与两家模拟界面一致；不产生新订单 | NOT_RUN |
| D02 单次 | 按下表做六例；检查有效量/预算/风险后确认一次，保存原 ID 并核账 | NOT_RUN |
| D03 等待观察 | 自然遇到未成/部分 GTC 时刷新、加载原任务，原 ID 与提交次数不增；未遇到则保留 NOT_RUN | NOT_RUN |
| D04 活跃重启 | 至少一例在 EXECUTING/WAITING_HEDGE 时正常停机；旧进程退出后用原库重启，原 ID 保留且不重发 | NOT_RUN |
| D05 短循环 | 下表六组各跑 2–3 轮，逐轮核账，前轮可靠 HEDGED 后才有下一轮 | NOT_RUN |
| D05-10 十轮 | 六组短循环全通过后，选一个已通过的并发组合跑十轮 | NOT_RUN |
| D06 收尾 | 每阶段及最终查清全部原单、挂单、成交、持仓与残差，归档证据 | NOT_RUN |

| 模式 | 现货 / 合约 | 单次结果 | 短循环结果 |
| --- | --- | --- | --- |
| CONCURRENT（并发） | Bitget / OKX | D02-1 NOT_RUN | D05-1 NOT_RUN |
| SPOT_FIRST（现货先） | Bitget / OKX | D02-2 NOT_RUN | D05-2 NOT_RUN |
| CONTRACT_FIRST（合约先） | Bitget / OKX | D02-3 NOT_RUN | D05-3 NOT_RUN |
| CONCURRENT（并发） | OKX / Bitget | D02-4 NOT_RUN | D05-4 NOT_RUN |
| SPOT_FIRST（现货先） | OKX / Bitget | D02-5 NOT_RUN | D05-5 NOT_RUN |
| CONTRACT_FIRST（合约先） | OKX / Bitget | D02-6 NOT_RUN | D05-6 NOT_RUN |

选择高于共同最小数量/金额、满足精度的最小实用量，并确认预算和最大可能持仓；**离线例子的 1 BTC 不是建议下单量**。报价币买入可能合法超额，循环累计/尾轮按实际成交计算。

并发为两笔市价，等量时无需 GTC；顺序为第一腿市价加对侧一笔 GTC。跨所价差可能使 GTC 长期等待，不能改价追单、换单或手改完成。D03 不人为凑部分成交，确定性故障见离线报告；D04 仅重启已完成任务不算通过。

完整放行需要必需能力、D01、六例 D02、至少一次 D04、六组短循环及一组十轮、D06 全部 PASS；O01–O15 证据齐备、全仓测试通过、全部差异可解释。D03 未自然发生须明示 NOT_RUN。结论只覆盖记录版本、市场、账户模式和场景，不扩大到正式资金保证。

</details>

<details>
<summary>核账记录与风险专项：保存证据时展开</summary>

每例比较三方：应用任务及完整对账报告、本地订单与提交事实、两家模拟 UI 成交。只保存脱敏白名单字段，不保存凭证、签名头/URL 或完整私有请求响应。

| 记录 | 要填写的内容 |
| --- | --- |
| 身份与基线 | 案例、操作员、UTC 起止、commit、Node/CCXT 版本、环境、别名、专用库标识；初始余额/持仓/挂单 |
| 输入与原 ID | 模式、两所角色、交易对、目标/有效基础币量、预算、价格、精度、contractSize；父循环/轮次/子任务及 client/exchange ID |
| 提交与成交 | 每角色方向/类型/请求量、提交尝试次数、最终状态、累计毛成交、合约张数、GTC 成交；查询次数另列 |
| 独立核账 | S=现货累计基础币；C=合约累计张数×绑定 contractSize；S-C 须精确零，包含原 GTC、不重复累计快照 |
| 费用与恢复 | 手续费币种/数量、余额及持仓净变化、已有仓位/资金费/人工差异；检查点、重启前后 ID、前后轮可靠顺序 |
| 判定与收尾 | 三方证据路径、预期/实际差异、PASS/FAIL/BLOCKED/NOT_RUN；未决单/敞口、操作员处置、重核及库/日志归档 |

`closed` 可能只成交部分量；不用委托量、舍入或容差替代事实。例：S=1、合约600张×0.001=0.6，原GTC400张成100张后 C=0.7、残差0.3；仍等原400张，不另补300张。反向残差只补现货0.4。HEDGED 按毛成交配平：现货毛成交1、费用0.001 BTC 时净到账0.999，差异另记。

UI 只有一条订单不能证明只发送一次，还须核对本地提交事实和离线账本。未知差异保持 BLOCKED；人工交易单列，不计为系统自动成功。人工处置后，系统不会自动核验原持久授权是否仍适合继续。

风险专项需显式设置 `TRADING_POSITION_RISK_ENABLED=true`，仅使用 demo 来源与别名；只核对正常字段、单位和页面，不提高杠杆或耗尽保证金制造强平/ADL。缺字段不能当零风险；Bitget 全仓不启用账户级 crossedRiskRate 数值报警，OKX 共享保证金池不复制为逐交易对独立风险。边界、过期和缺口由离线数据验证。

外部通知在 demo 强制关闭；真实通知可达性须另行明确授权、在专用测试群验收。风险字段能力与真实通知目前均为 NOT_RUN，对冲通过不能代替专项通过。

</details>

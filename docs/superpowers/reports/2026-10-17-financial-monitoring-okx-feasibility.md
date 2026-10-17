# financial 监控报警迁移与 Bitget／OKX 持仓风险监控评估

日期：2026-10-17。状态：可行性评估及推荐设计方向；不是已批准 spec 或实施 Plan。

本报告的分期已获用户明确确认：第一期为 Bitget 经典账户／OKX 的持仓风险、页面报警及钉钉，其他能力后续迁移。具体覆盖、阈值、故障恢复和技术选型现已汇入[第一期设计](../specs/2026-10-17-position-risk-monitoring-design.md)，用户要求继续，已推进到实施计划。用户最新确认：Bitget 全仓第一期采用标记价／预估强平价接近度报警，暂缓 crossedRiskRate 数值报警；ADL、OKX 及 Bitget 逐仓保证金报警保留。G1 官方语义缺口仍存在，但仅约束后续启用该字段，不再阻塞本期交付；暂缓项在页面声明范围，不制造持续故障报警。

## 1. 结论与适用范围

可以迁移，推荐将 financial 的业务规则迁入 trade-ops 的 TypeScript 进程，复用现有 CCXT、SQLite、decimal.js 和页面基础。Go 源码不能直接作为 TypeScript 模块使用；应迁移规则、通知协议和测试场景，并重新接入数据源与报警生命周期。

用户已明确：OKX 与 Bitget 同类，监控保证金风险及 ADL、强平相关风险；Bitget 沿用原 financial 的经典合约账户。以上决定见相邻 decision trace。原报告对“订单监控”的成交状态分支评估已被本次范围澄清替代，账户普通订单采集、订单 WebSocket 和算法单观察不纳入本次设计。既有对冲订单查询、恢复与展示设计继续适用。

技术上可实现。需要迁移既有强平价检查，并为 Bitget 经典账户和 OKX 增加真正的保证金风险、ADL 数据采集。financial 当前没有 ADL 检查，不能将新增 ADL 能力写成已有逻辑的直接搬迁。其余 financial 监控能力仍按迁移清单评估，未因这次 OKX 范围澄清被删除。

既有 `../specs/2026-10-17-hedge-monitoring-design.md` 已获批准，实施计划尚待执行确认。其相邻 decision trace 已记录“页面报警加钉钉通知”，最新正文也已同步该选择；本评估沿用该决定，不重复询问通知通道。本评估不覆盖其他工作正在修改的文件；后续迁移设计应复用该报警出口，避免两套钉钉投递实现。

## 2. financial 实际提供什么

以下路径均相对 `/Users/dayong/myspace/myproject/financial`。

| 能力与来源符号 | 当前逻辑 | 迁移判断与缺口 |
| --- | --- | --- |
| `internal/monitor/monitor.go::checkSpotPriceAlerts` | 交易对最新价严格大于或小于配置阈值，钉钉提示并请求语音通知 | 可迁移，工作量低；trade-ops 已有 `fetchLastPrice`，需增加按交易所配置的规则和数据新鲜度 |
| 同文件 `checkLoanPledgeRate` | Bitget 进行中质押借贷的抵押率达到阈值 | 可迁移，工作量中；现有 gateway 没有该能力，需要 Bitget 专用只读适配。不能将 Bitget 质押率直接解释为 OKX 保证金率 |
| 同文件 `checkFutureLiquidPrice` | Bitget USDT 合约；多头用强平价/标记价，空头用标记价/强平价，与阈值比较 | 可迁移并扩展 OKX，工作量中；需独立持仓风险快照、持仓方向和空值语义 |
| 同文件 `checkErc20Balance` | 指定地址代币原始整数余额与阈值比较 | 可迁移，工作量中；当前 trade-ops 没有链上读取模块，需链配置、地址/ABI 与整数精度处理 |
| `internal/monitor/usdd.go::checkUsddHealth`、`usdd_fetch.go` | ETH/BSC/TRON 指定地址的 USDT 余额按各自 decimals 归一后求和，低于阈值报警 | 可迁移，工作量中偏高；包括 TRON 地址转换及兼容 RPC，不等于 USDD 的全部储备或偿付能力证明 |
| `monitor.go::StartHealthCheck`、`main.go` | 启停通知；每日 10/22 点存活通知；周二四六 21 点语音检查 | 可迁移，工作量低；应明确时区与每个时段去重。进程自报存活不能检测自己已崩溃 |
| `alertutils.DingWarnf/DingError` | rainbow-goutils 转交钉钉机器人发送 text/markdown，可加签 | 协议可迁移，工作量低；持久待发送、去重、退避、投递失败可见需要新增 |
| `pkg/huyiwuxian/client.go::VoiceNotice`、`phoneutils.VoiceNoticeWarn` | 互亿无线语音；风险命中时每轮合并为一次电话，内容为通用报警提示 | 可迁移，工作量低至中；已确认留待后续，HTTPS 接口和现行服务合同需在相应阶段查官方资料后定稿 |
| `internal/monitor/fundrate_archive.go::StartFundRateArchive` | CoinGlass 资金费率定时归档 | 在同目录，但属于独立采集任务，不能因目录整体搬迁就默认替换 trade-ops 已有资金费率同步；若需迁移需明确数据产品与关系 |

`main.go` 仅创建 Bitget 适配器。financial 虽有订单查询/交易 SDK，所检查的监控入口并没有持续跟踪普通订单成交状态的循环，也没有 OKX 监控实现。

## 3. 不应继承的行为

1. **通知与检查相互阻塞。** `runExchangeCheck` 串行执行四类检查，检查内部直接发送钉钉。底层钉钉 `Robot.send` 使用 `http.DefaultClient`，调用链传入 `context.Background()`，未设置单次截止时间。新设计应把采集、判定和通知解耦，并对外部请求设置超时。
2. **没有持久业务去重。** 已检查的 `Monitor → DingHelper → DingTalkChannel → Robot.send` 链路没有报警实例、恢复状态或持久发送队列；条件持续满足会反复尝试通知。重新执行整组检查也可能重发前面已命中的规则。
3. **通知关闭与成功混淆。** `alertutils.DingText` 在 helper 缺失时返回 nil，语音客户端在 disabled 时也返回 nil。新设计要区分未启用、配置错误、待发送、服务商受理和发送失败，不能把未发送记为成功。
4. **数据失败可能被跳过。** `checkSpotPriceAlerts` 在单交易对取数失败后继续并返回 nil；`checkFutureLiquidPrice` 字段解析失败后跳过该持仓。迁移时需保留逐对象失败和过期状态，不能用“本轮没发现风险”代表所有检查正常。
5. **持仓风险判断不完整。** `checkFutureLiquidPrice` 用 `Available == 0` 跳过持仓；可平数量为零不能证明没有持仓风险。应核对实际总持仓，并保留无可用强平价的未知状态；未知方向也不能自动按空头计算。
6. **链配置未真正生效。** `checkErc20Balance` 虽显示 `alert.Chain`，实际固定 `MustGetChainURL("eth")`。迁移时必须按规则选择链，不能复制这个错配。
7. **数值与传输。** 价格/比率的 float64 比较改用十进制字符串与 decimal.js；链上原始数量用 bigint，先按 decimals 归一。旧语音客户端硬编码 HTTP，迁移前需要核验服务商安全传输方案。

上述是与迁移相关的源码结论，不是对 financial 的完整代码审查，也未读取其真实配置。

## 4. 已收敛的 Bitget／OKX 持仓风险方案

### 4.1 三项风险分别判定

| 风险 | 判定含义 | 与其他指标的关系 |
| --- | --- | --- |
| 保证金风险 | 账户或逐仓权益相对维持保证金需求的安全程度 | 以交易所对应账户模式的原始风险字段为依据，不能只看可用余额或杠杆倍数 |
| 强平价格接近程度 | 标记价离交易所提供的预估强平价有多近 | 保留 financial 的规则，作为补充证据；全仓风险不能只靠单个仓位强平价 |
| ADL 风险 | 本仓位被选为自动减仓对手方的优先程度 | 与自身保证金不足强平不同，盈利且保证金充足的仓位也可能有高 ADL 风险 |

高风险指标只证明风险升高，不证明已经发生强平或 ADL。若以后需要“已发生事件”的审计报警，应另接历史持仓/账单证据，不能根据仓位减少或指标消失自行归因。本次只观察与报警，不自动加保证金、调整杠杆、撤单或平仓。

### 4.2 数据源与语义

| 项目 | Bitget 经典合约账户 | OKX |
| --- | --- | --- |
| 持仓与标记/强平价 | `GET /api/v2/mix/position/all-position`；`total/holdSide/marginMode/markPrice/liquidationPrice` | `GET /api/v5/account/positions`；`pos/posSide/mgnMode/markPx/liqPx` |
| 全仓保证金风险 | `GET /api/v2/mix/account/accounts` 保留保证金币种和 `assetMode`；crossedRiskRate 数值报警已后置，本期全仓用价格接近度＋ADL | `GET /api/v5/account/balance` 的原始 `mgnRatio`；Futures mode 读取对应币种 details 层，多币种/组合保证金按账户层取值 |
| 逐仓保证金风险 | 持仓原始 `marginRatio`，与档位参数 `keepMarginRate` 区分 | 持仓原始 `mgnRatio`；不能拿全仓指标代表某个逐仓仓位 |
| ADL | `GET /api/v2/mix/position/adlRank`，`productType=USDT-FUTURES`；使用 `rank` | 持仓原始 `adl`，官方当前定义为 0–5，数值越大优先级越高 |
| ADL 注意项 | 官方 2025-07-29 已把 `adlRank` 标记弃用；`rank` 越接近 1 越危险 | 等级不是减仓概率；缺失不是 0，达到最高级也不代表必然发生 ADL |

Bitget 经典 ADL 文档的响应是数组，包含 `symbol/marginCoin/holdSide/rank`；不能使用 UTA `/api/v3/position/adlRank` 的响应、权限或限频合同。经典 ADL 与全部持仓文档均列 5 次/秒/UID；账户列表列 10 次/秒/UID。采集频率必须计入同一账户的现有业务请求预算，不以此上限设计满负荷轮询。

Bitget 的官方经典强平说明描述维持保证金风险率达到 100% 时进入相应处置；OKX 官方原始保证金率是越低越危险，1.0 对应 100% 边界。两家字段不能只按名字合并成一个无来源的 `marginRatio`。正式 spec 需把每个账户模式、字段、单位、比较方向和阈值写成显式规则，未完成验证的模式显示“不支持/无法判定”。Bitget 接口页仅给出 `crossedRiskRate` 的名称而未列计算式，应使用交易所报告的值，不自行用账户权益拼一个替代公式。

**CCXT 差异已有源码证据：** 锁定 4.5.68 的 `okx.parsePosition` 用 `mmr / collateral` 推导统一 `marginRatio`，没有直接采用原始 `mgnRatio`；这个派生值不能套用 OKX 官方 `mgnRatio <= 1` 的风险规则，特别是全仓。新增适配器从白名单原始字段读取精确字符串，保留原始口径及适用层级。

### 4.3 强平价与缺失证据

沿用 financial 的接近度：多头 `liqPrice / markPrice`、空头 `markPrice / liqPrice`，越接近 1 越接近预估强平价；达到或越过 1 不能再当作普通等待。只在方向、总持仓和正价格已验证时计算，以 decimal.js 保存精度。页面应直接显示公式和两端价格，避免把接近度误称为账户保证金率。

- Bitget `total` 才是总持仓，不能因 `available=0` 就跳过风险。官方对 `liquidationPrice<=0` 的含义是“当前低风险、此时没有强平价”，不是“永不爆仓”；显示为当前不适用，并继续保证金及 ADL 检查。
- OKX `liqPx` 是估计值，会随权益、其他仓位及资金费改变；空值/不适用字段显式展示。仅支持已验证模式，不为缺失值自算强平价。
- 一项指标不可用时，其他已知风险仍可独立报警，同时保留该项监控缺口；不能因 ADL 查询失败清除已知保证金报警。
- Bitget 持仓与 ADL 分两次获取，按账户、产品、symbol、marginCoin、holdSide 关联；同键重复、缺项或取样期间仓位变化标记不完整并后续补查，不能合成原子快照或把缺项当作零风险。

### 4.4 推荐采集方式与范围

一期推荐 REST 周期采集，默认提案为每个账户每 10 秒一轮、单请求 5 秒超时、同账户不重入、持续 30 秒无可信更新产生数据过期报警。这些默认值现已随第一期设计进入实施计划，不是已验证的生产时延保证。Bitget 和 OKX 独立调度，页面刷新只读本地；不因某个接口超时阻塞另一家，也不在这轮引入订单 WebSocket。

按原 financial 的账户扫描方式，推荐覆盖已配置账户内 USDT 合约的现有持仓，包括手工及其他程序建立的仓位。OKX 一期产品建议限定 USDT 线性永续；多空及全仓/逐仓保留身份维度。只读监控不应复用下单预检的“必须双向持仓”等限制，观察到单向持仓时按官方符号语义识别方向；未支持的产品/账户模式显示覆盖缺口，不静默跳过后报健康。产品与账户模式覆盖清单以第一期 spec 第 2 节为准。

本期 OKX 全仓保证金风险按真实保证金池报警，消息列关联仓位，避免同一账户问题被重复生成几十条报警；Bitget 全仓账户保证金率已暂缓，以每仓位价格接近度与 ADL 提示风险；逐仓和 ADL 按仓位报警。各指标配置独立阈值和恢复条件，不能把 Bitget 的 rank 映射成未经证明的 OKX 5 格灯，也不能用 ADL 替代强平接近度。

现有 `OrderMonitor.recoverOnce` 调用 `HedgeCoordinator.confirmAndExecute`，属于交易恢复执行链。新采集器只取得读取能力，持仓数据写入独立观测表；不写策略订单、不触发补单或推进终态。报警和钉钉投递复用既有对冲展示设计的共用出口。

## 5. 迁移方案比较

| 方案 | 完整性 | 业务复杂度 | 实现/运维复杂度 | 结论 |
| --- | --- | --- | --- | --- |
| TypeScript 原生迁移规则，集中报警与通知 | 能覆盖所有确认规则，并共享现有 UI/SQLite；链上读取另加适配 | 一套规则状态、一个报警生命周期 | 中；需要重写 Go 适配，但沿用主进程及现有库 | 推荐作为目标架构 |
| 保留 financial Go 进程作为独立采集服务 | 可保留 Go 规则；仍需修补上述缺陷、增加 OKX 和跨服务事件传输 | 两套配置、健康、部署与去重归属 | 中到高；可少改链上 SDK，但多一个长期运行服务 | 只有明确需要持续独立运行 Go 服务时考虑 |
| 完整引入 Prometheus/Grafana/Alertmanager 等平台 | 适合多服务指标运维，但订单事实、精确数量与补查仍要业务实现 | 规则分散到平台和应用 | 高；新增部署与维护，无法省掉交易专用模型 | 当前没有足以抵消成本的需求依据 |

不建议逐行翻译后保持旧发送模式：它无法补齐监控失明、通知丢失和重复报警等必要行为。

## 6. 推荐的最小架构与交付顺序

```mermaid
flowchart LR
    A[现有对冲持久事实] --> R[规则判定]
    B[只读账户与行情采集] --> R
    C[链上余额采集] --> R
    R --> S[SQLite 观察结果与报警实例]
    S --> UI[监控页面]
    S --> Q[持久待发送记录]
    Q --> D[钉钉发送器]
    Q -. 如确认保留 .-> V[语音发送器]
```

- 采集记录成功时间、来源、覆盖范围与失败证据。规则按稳定的“规则+账户/链+对象”键识别异常，不能用会变化的报错文本作主键。失败对象保持未知/过期，不清除既有风险报警。
- 报警首次发生、升级、持续提醒、恢复分别定义；持续命中只更新同一实例，恢复需新可靠证据。阈值、冷却、恢复条件与定时通知时区在 spec 中一次确认。
- 报警状态与待发送记录原子持久化，后台发送不阻塞交易或采集；业务异常和通知失败分别保留。关联对冲设计最新决策已要求通知异常后退避重试，旧的 UNKNOWN 长期暂停建议不再适用。关联决策随后已确认 C：渐增到每 30 分钟持续重试，无自动截止，并以当前报警状态汇总积压；第一期设计及实施计划已同步。非法配置、身份/单位冲突立即报告而非盲目重试。错误包含本次对象、失败检查、实际值和脱敏证据，遵循 `fail-fast-with-evidence`。
- 钉钉的 HTTP 成功还需校验业务码；投递最多能证明服务商受理，不能声称用户已读。C 方案覆盖未知投递时沿原通知 ID、冻结参数及历史继续；事实变化时保存关联的新摘要并继承退避，明确可能重复，不把本地 ID 称为上游幂等；同一未结束请求不并发重发，已持有成功响应则只补记结果。永久错误保留受阻及人工核对指引，不承诺端到端恰好一次或外部通知必达。
- 语音若纳入，单独定义升级与冷却策略，避免每轮阈值命中都拨打；不得以钉钉发送失败掩盖原报警。
- 普通监控只读接口不执行交易、不调用协调器；浏览器从本地查询快照，不能因用户刷新而放大交易所请求。整进程失效通知需外部探活，同进程心跳不能替代它。

已确认按独立可验收范围分期：第一期为共用报警与钉钉出口，以及 Bitget 经典账户／OKX 的保证金、强平接近度、ADL 监控；价格、Bitget 借贷、健康通知、ERC20/三链 USDT 和语音能力留待后续，其内部先后顺序尚未决定。既有对冲展示设计可共用报警出口，独立验收。没有删减后续迁移能力。

## 7. 技术栈与待裁决项

| 技术 | 沿用/新增；状态 | 用途与理由 |
| --- | --- | --- |
| Node >=20、TypeScript、Fastify 5.x | 沿用；现有选型 | 统一主服务、只读 API 与页面；依赖版本沿用锁文件 |
| CCXT 4.5.68 | 沿用；统一经 CCXT 接入已确认 | 交易所请求唯一接入库；通过其专用原始方法获取经典 ADL/账户风险，复用签名及 transport，不另加官方 SDK 或手写交易所 HTTP 客户端；不新增 WS |
| decimal.js 10.x、bigint | 沿用库/语言能力；现有选型 | 价格、比例、合约转换及链上原始数量，避免浮点阈值误差 |
| better-sqlite3 12.x | 沿用；按第一期设计复用共享表并扩展风险来源 | 复用既有单进程独占连接和迁移机制，重启可恢复 |
| Pino、原生 HTML/CSS/JS | 沿用；现有选型 | 诊断与展示，不新增前端框架 |
| Node fetch、crypto | 内置；共享选型已确认 | 钉钉 HTTP 和 HMAC 加签，无需 Go 运行时；复用已批准对冲设计第 9 节的协议与投递设计 |
| EVM/TRON 读取依赖 | 新增；范围与选型待确认 | 若迁移链上能力，需要成熟 ABI/地址校验方案；当前不提前选择完整 Web3 SDK 或版本 |
| node:test、fake gateway/sender、临时 SQLite/时钟 | 沿用；现有验证方式 | 不访问真实交易所或通知渠道即可验证边界 |

已确认 OKX 持仓风险范围、Bitget 经典合约账户、钉钉选择、第一期范围，以及统一通过 CCXT 接入交易所（最新确认见第一期 spec 相邻决策记录）。用户已要求继续，第一期计划按设计中的产品/账户模式覆盖、默认阈值与恢复条件、周期/超时及已确认共享投递方案落实；链上选型在后续对应阶段处理，不再追问订单成交监控、UTA 账户、分期或 CCXT 接入方式。

## 8. 验收重点与证据边界

后续实现必须覆盖：阈值相等/越界、Bitget 与 OKX 比率比较方向、CCXT 派生比例与 raw mgnRatio 不同、经典 rank 与弃用 adlRank 区分、盈利仓位 ADL 高风险、保证金安全而 ADL 危险、多空方向、保证金池与逐仓层级、缺失/不适用强平价、可平数量为零但仍有持仓、两次采集的身份不一致、单指标失败与过期、不同链 decimals、任一链取数失败、报警重启去重、发送失败与成功前后崩溃窗口。只读监控测试同时断言下单/撤单/账户修改调用为零；不能用监控数据替代原完全对账。

评估及后续计划只做源码/文档检查与纯离线 CCXT 探针（解析及六条方法绑定）；最新结果见[计划核对报告](2026-10-17-position-risk-monitoring-plan-review.md)。未运行服务或业务测试，没有读取真实 credentials、真实配置或业务数据库，没有访问任何交易所 API，也未发送钉钉或语音。结论证明已有源码和公开接口支持方案，不证明真实账户权限、生产延迟、限频余量或通知可达性。

### 公开资料（2026-10-17 获取）

- [Bitget 经典持仓与 ADL 接口](https://www.bitget.com/docs/catalog/classic-contract-position/classic-contract-position)：`all-position`、经典 ADL `rank` 和弃用字段说明。
- [Bitget 经典账户接口](https://www.bitget.com/docs/catalog/classic-contract-account/classic-contract-account)：账户层 `crossedRiskRate`、保证金币种、assetMode。
- [Bitget 经典更新日志](https://www.bitget.com/zh-CN/legacy-docs/classic/changelog)：2025-07-29 新增 `rank` 并弃用 `adlRank`。
- [Bitget 强平说明](https://www.bitget.com/futures/introduction/liquidation-summarize)：标记价、保证金风险与全仓/逐仓处置机制。
- [Bitget ADL 说明](https://www.bitget.com/support/articles/12560603800805)：自动减仓对手方优先级，不等于自身保证金不足。
- [OKX 持仓](https://www.okx.com/docs-v5/en/#trading-account-rest-api-get-positions)：`adl/liqPx/mgnRatio` 与持仓模式语义。
- [OKX 余额](https://www.okx.com/docs-v5/en/#trading-account-rest-api-get-balance)：不同账户模式的保证金率层级。
- [OKX 强平与 ADL 说明](https://www.okx.com/help/frequently-issues-of-contracts-for-compulsory-liquidation)。

以上官方文档通过 Firecrawl MCP 成功取得正文，HTTP 200；未请求交易所业务 API。Bitget 旧 `/api-doc/` 链接会跳转到 UTA 概览，已改用明确标注 Classic 的文档，未用 UTA 合同替代经典账户。

### 可复现离线核对

| 命令/工具 | 退出/状态 | 关键输出 |
| --- | --- | --- |
| `rg -n 'func \(m \*Monitor\)' /Users/dayong/myspace/myproject/financial/internal/monitor/monitor.go /Users/dayong/myspace/myproject/financial/internal/monitor/usdd.go` | 0 | 价格、借贷、强平、ERC20、三链 USDT 与健康通知符号 |
| `rg -n -e 'const marginRatio =' -e 'v2/mix/position/adlRank' node_modules/ccxt/js/src/okx.js node_modules/ccxt/js/src/bitget.js` | 0 | `okx.js:6379` 计算派生比率；`bitget.js:476` 声明经典 ADL 路径 |
| `rg -n -i -w 'adl' /Users/dayong/myspace/myproject/financial/internal/monitor` | 1（无匹配） | 结合已读监控入口，未发现既有 ADL 规则 |
| `python3 /Users/dayong/.agents/skills/superpowers-decision-trace/scripts/decision_trace.py read docs/superpowers/reports/2026-10-17-financial-monitoring-okx-feasibility.md` | 0 | 持仓风险范围、Bitget 经典账户、分期及首期范围三项明确决策 |

### 一致性自检

- ✅ 会话：采用用户明确的持仓风险范围与 Bitget 经典账户；移除不再适用的普通订单观察设计，沿用已确认的钉钉选择。
- ✅ 纵向：保证金风险、强平接近度、ADL 三项概念与判定职责一致；采集与交易恢复隔离，已确认分期未隐含删除链上或语音能力。
- ✅ 横向：现有能力定位到源文件和符号；推荐模块均标为新增，没有把草案或依赖提供的方法称为已接入功能；已形成第一期实施 Plan，尚无业务源码/PR/实际接口变更。
- ✅ 配置：仅列技术栈与配置决策项，未新增运行配置，不读取真实环境文件；第一期采用已确认的现有库与共享通知协议，链上选型留给后续阶段。
- ✅ 文档：当前源码与两家官方持仓风险文档语义吻合；经典接口与 UTA 接口明确区分，未声称生产验证。
- ✅ 既有设计关系：交付前重读后，既有对冲展示 spec 正文与相邻 trace 均已采用钉钉；本评估与其通道选择一致。
- ✅ 最新范围：用户确认 Bitget 全仓采用标记价／预估强平价接近度，账户保证金率数值报警后置；G1 仍待官方证据，但不再阻塞第一期，范围提示不能写成账户整体安全。
- ❌ 实施尚未完成：已形成计划，尚未执行业务实现与运行验收。

评审结论：调整后的第一期总体可行，以独立 REST 只读采集器接共用报警出口。Bitget 全仓保证金率数值分类已后置，未来启用仍需补齐 G1；本期按价格接近度＋ADL 验收。第一期方案已推进至实施 Plan，计划执行尚待批准。

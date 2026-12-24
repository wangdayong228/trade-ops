# trade-ops

trade-ops 是一个只在本机回环地址提供 HTTP 操作界面的现货与永续对冲开仓服务。支持 Bitget 与 OKX，现货和合约可选同一家或不同交易所；单次、串行循环及三种执行模式均适用。在一个 Node.js 进程、一个 SQLite 数据库、一个协调器和订单监控器中完成“开空合约，同时买现货”。平空并卖出现货尚未实现。

OKX 同所两腿共用账户资金，预检按两次可用 USDT 的较小值检查现货成本与合约保证金合计，不能将两次余额相加。Bitget 仅支持可核实经典合约账户来源的余额，现货与 USDT-FUTURES 分别检查；UTA 或缺少经典账户来源证据时拒绝预检。确认复检与循环后续轮次执行同样的资金规则。服务启动仍须配置 Bitget、OKX 两家。

## 文档导航

| 文档 | 用途 |
| --- | --- |
| [操作员使用说明](docs/usage/operator-guide.md) | 本机界面逐步操作、执行模式、状态与恢复、错误诊断 |
| [功能清单](docs/manual/feature_list.md) | 非规范愿望清单（含未实现项） |
| `docs/superpowers/` | 历史设计与实现计划，不是当前操作契约 |

## 运行要求

- Node.js 20 或更高版本。
- Bitget 和 OKX 账户均已配置 USDT 现货与 USDT 线性永续合约。
- 合约账户必须已经处于双向持仓（hedged/long-short）模式；单向持仓模式会在预检阶段被拒绝，服务不会自动切换账户设置。
- 预检确认的合约保证金模式、双向持仓模式和杠杆是不可变的执行约束。执行或恢复入口会先对账已有订单；只有当本轮对账授权一笔新订单时，服务才会在提交前重新读取合约账户设置。设置未知、发生漂移或无法确认时不会继续创建新订单，但不会阻断已有订单的查回和终态化；服务始终不会自动修改这些设置。
- OKX 已确认双向持仓模式、但没有当前合约的有效空头持仓时，服务选择全仓（`cross`），只读查询该合约的全仓杠杆，通过后续预检后以 `tdMode: cross` 开空。有效空头要求 symbol 匹配、contracts 为有限正数且 side 为 `short`；空列表、仅多头、其他合约和零/无效数量行均不提供空头设置。有有效空头时仍从持仓读取保证金模式与杠杆并校验一致性。杠杆无法确认或不是有限正数时继续拒绝。
- 每个 API key 必须具有读取和交易权限，必须关闭提现权限。
- 服务只能以单进程运行。不得让两个进程、两个容器或两台机器同时打开同一个数据库并执行对冲任务；本期没有跨进程协调能力。

账户设置无法确认时，错误说明会保留本次读取证据：OKX/Bitget 无法识别的模式、杠杆字段与原值，或 OKX 全仓杠杆查询返回的市场/模式不匹配。CCXT 已归一化的字段也会附上仍可读取的原始对应字段；凭证和完整账户响应不会输出。`unknown` 表示服务无法确认，具体原因见同条错误的 `message` / `evidence`。

安装、检查和启动：

```bash
npm install
cp .env.example .env
npm test
npm run build
npm start
```

> 两层自动测试见[简明手册](docs/usage/demo-integration-test-guide.md)：离线运行 `npm run test:integration`；配置专用 Demo 环境后单独运行 `npm run test:demo -- --config /absolute/demo-test.json --execute`，自动执行并核账。模拟入口不加载 dotenv，关闭资金费率采集和外部通知；[main 合并验证](docs/superpowers/reports/2026-10-18-demo-trading-main-integration.md)仅为离线证据，联网 D 系列仍为 NOT_RUN。

`npm start` 运行已经构建的 `dist/src/main.js`，因此修改源码后应先执行 `npm run build`。默认界面地址是 `http://127.0.0.1:3000/`。界面操作见 [操作员使用说明](docs/usage/operator-guide.md)。

持仓风险页：`http://127.0.0.1:3000/position-risk.html`。默认关闭采集；启用配置、支持范围、阈值与钉钉投递说明见[持仓风险监控](docs/usage/operator-guide.md#持仓风险监控与钉钉)。

## 环境变量

以下六个凭证变量都是必填项：

| 变量 | 含义 |
| --- | --- |
| `TRADING_BITGET_API_KEY` | Bitget API key |
| `TRADING_BITGET_SECRET` | Bitget API secret |
| `TRADING_BITGET_PASSWORD` | Bitget API passphrase/password |
| `TRADING_OKX_API_KEY` | OKX API key |
| `TRADING_OKX_SECRET` | OKX API secret |
| `TRADING_OKX_PASSWORD` | OKX API passphrase/password |

其他配置：

| 变量 | 默认值 | 规则 |
| --- | --- | --- |
| `TRADING_EXCHANGES` | 无 | 必填；本期集合必须恰好是 `bitget,okx`。逗号两侧空白会被去除；空项、重复项、未知交易所或只配置一家都会拒绝启动。 |
| `FUNDING_RATE_SYNC_INTERVAL_MS` | `3600000` | 资金费率市场发现、增量和失败重试的调度周期，单位为毫秒。只接受规范十进制整数 `60000` 到 `86400000`；不接受空白、符号、前导零、小数或指数。 |
| `TRADING_BITGET_SPOT_PROTECTION_PERCENT` | `0.5` | Bitget 现货首单的保护幅度，单位为百分数：最高买价不超过参考价加此幅度。只接受 `0` 到 `5`、最多两位小数的规范十进制数；非法值拒绝启动。启动时读取一次，修改后须重启；当前值见启动日志。 |
| `TRADING_DATABASE_PATH` | `./data/trade-ops.sqlite` | 本地 SQLite 文件路径。拒绝 `:memory:` 和 `file:` URI；相对路径以启动进程的当前工作目录为基准，父目录会自动创建。 |
| `HOST` | `127.0.0.1` | 只接受数字形式 `127.0.0.1` 或 `::1`。不接受 `localhost`、主机名、空白、`0.0.0.0`、`::` 或任何外部地址。 |
| `PORT` | `3000` | 只接受规范十进制整数 `1` 到 `65535`；不接受空白、前导零、小数、指数或符号。 |

本地启动时，先复制示例并只在本机填写真实值：

```bash
cp .env.example .env
npm run build
npm start
```

默认入口会从启动进程的当前工作目录自动加载可选的 `.env`。已经存在的系统环境变量优先，`.env` 不会覆盖它们；如果所有配置都由进程管理器或 shell 注入，`.env` 不存在也允许继续启动。显式调用 `composeService({ env })` 的测试或嵌入场景不会读取 `.env`。不要把包含真实凭证的 `.env` 提交到版本库。

生产环境应使用专用系统用户和进程管理器注入凭证，不要把凭证写进仓库、SQLite 或普通日志。建议数据库使用绝对路径，例如 `/var/lib/trade-ops/trade-ops.sqlite`；目录仅允许服务用户访问（建议 `0700`），数据库及备份仅允许服务用户读写（建议 `0600`）。备份前停止服务并等待正常关闭，随后把主 SQLite 文件作为一个一致的离线文件备份；不要在仍有 `-wal`/`-shm` 活动写入时只复制主文件。恢复备份前先保留当前数据库的只读副本。

数据库必须位于正确支持 SQLite/VFS 文件锁的本地文件系统，不支持 NFS、SMB 或其他网络挂载。同一个数据库文件同一时刻只能由一个 trade-ops 进程持有；服务运行时，其他 SQLite 工具也不能并行读取。检查、迁移和备份前必须先停止服务并等待数据库关闭。进程崩溃后，新实例通过 SQLite 原生锁接管并执行恢复；应用不创建或清理 PID 文件或独立 lock 文件。

启动会把受支持的策略 schema v1/v2/v3、已发布的监控版或循环版 v4，以及已知的“循环＋对冲监控”或“持仓风险”v5，在同一 SQLite 连接的一个事务中原子迁移到 v6。v6 同时保存循环父任务、轮次关联、两类监控的快照和共享报警/通知数据，保留既有订单、提交证据、事件与资金费率数据。任一步骤失败会回滚整条迁移；未知、混装或损坏的 schema 会阻止启动。升级前按上述步骤停机备份。原有确认复检失效状态和完整错误仍会保留，重启后可查看。

## 对冲进度、对账与报警

首页「对冲工作台」默认展示监控；点击「新建对冲」展开开仓与预检，收起后保留草稿。任务在执行中也显示状态、各腿提交/查回动作、每单成交和剩余量、事实阶段、对账逐项结果及时间线。确认受理后同页选中原任务；确认响应丢失时只读核对原任务，不自动重复确认。旧 `/hedges.html?id=<任务 ID>` 链接会跳到工作台并保留任务定位。监控 GET 仅读本地数据库，不触发交易所查询或下单。

Bitget 现货首单是带保护价的 FOK 限价单：要么按目标基础币数量全部成交，要么零成交；最高买价为最新卖价（缺失时用最新成交价）加保护幅度，再按价格步长向下取整。`SPOT_FIRST` 和 `CONCURRENT` 的预检用同一取价规则和幅度计算所需现货 USDT；`CONTRACT_FIRST` 的现货腿是 GTC，不加保护幅度。零成交时，`SPOT_FIRST` 以 `FAILED / NO_FILL` 结束，不提交合约单，循环停止；`CONCURRENT` 若合约已成交，会按合约成交均价挂等量现货 GTC，**该单成交前合约敞口一直存在**。OKX 现货首单与两家合约首单仍为市价单。

`WAITING_HEDGE` 显示“对冲中 · 等待 GTC 成交”。例如现货 `1 BTC`、合约市价 `0.6 BTC` 加 GTC 成交 `0.1 BTC`，展示残差 `0.3 BTC` 和成交匹配率 `70.00%`；匹配率不是任务完成率。只有 `HEDGED` 和适用的完整报告共同成立，才显示“完整性已验证”。页面在请求结束后 5 秒刷新，隐藏时暂停；10 秒超时或响应失效时保留最后快照并撤下当前健康展示。

服务端独立每 5 秒扫描报警。无法确认完整性持续 30 秒警告，执行无进展超过 60 秒警告，GTC 等待 5/15 分钟警告/严重，检查超过 30 秒未结束严重；完整性冲突、已知敞口受阻和监控持久化故障立即严重。阈值由 `MonitoringPolicy` 配置并通过 API 返回。报警只记录和通知，不授权重下单、撤单、消警或重开终态。

对冲监控与持仓风险共用一个持久 outbox、一个发送器及同一组配置。外部通知使用钉钉**群自定义机器人＋加签**，可选环境变量为 `TRADING_DINGTALK_ACCESS_TOKEN`、`TRADING_DINGTALK_SECRET`（成对配置）和 `TRADING_DINGTALK_AT_ALL_ON_CRITICAL`（默认 `false`）。未配置/配置错误不阻断已有订单恢复，页面明确显示外部报警不可用。协议用 Node 内置 fetch/crypto，无新增 SDK。通知可靠性、恢复及故障处理详见[操作员说明](docs/usage/operator-guide.md#对冲监控与钉钉报警)。

| 只读入口 | 内容 |
| --- | --- |
| `GET /api/hedges/monitoring` | 分页任务、全局摘要、监控和通知健康、生效阈值 |
| `GET /api/hedges/:id/monitoring` | 任务主状态、双腿、当前动作、报告和通知历史 |
| `GET /api/hedges/:id/events` | 分页订单/监控/通知时间线 |
| `GET /api/hedges/alerts` | 分页活动/恢复报警和全局数量 |

这些入口沿用本机 Host/Origin、安全头与脱敏边界。通知失败不改变对冲状态；整个进程或数据库不可用仍需独立外部探活，本服务不能保证自报宕机。

## 资金费率历史同步

服务在 HTTP 监听成功后启动一条只读、与订单执行隔离的资金费率链路。交易所固定为 Bitget 和 OKX；新市场只有同时满足 `active=true`、`swap=true`、`future=false`、`contract=true`、`linear=true`、`inverse=false`、`quote=USDT`、`settle=USDT` 才进入同步。Bitget 还要求 raw 产品为 `symbolType=perpetual` 且 `symbolStatus=normal`；OKX 要求 `instType=SWAP`、`ctType=linear`、`state=live`，且 quote 与 settle 的 raw 币种一致。状态缺失、未知或身份冲突时，本轮发现按不完整处理：不新增或停用市场，不猜测为 active，并保留已知市场供后续安全重试。

系统只保存公共历史接口返回的已结算费率：Bitget 读取 raw `fundingRate`，OKX 只读取 raw `realizedRate`。当前预计费率、下一期预测费率和实时未结算快照均不保存；OKX 同一响应中的预测 `fundingRate` 也不会写库。费率以严格验证后的原始十进制字符串保存，不经过 JavaScript `number`。

每个新发现的目标 market 独立回填接口当前可见历史，完成后立即执行增量，不等待其他 market；后续按 `FUNDING_RATE_SYNC_INTERVAL_MS` 调度，默认每小时一次。active market 每 24 小时从头执行一次全可见范围复核，以发现迟到记录和修订。market 明确变为 inactive 后停止普通增量，但必须先完成最后一次全范围复核；以后再次明确 active 时，必须先成功完成专用 reactivation 全范围任务，才能恢复普通增量。

这里的“完整”只表示已经按该交易所的终止规则遍历本次接口可见范围，并且只验证到持久化的 `last_caught_up_cutoff_ms`。OKX 必须继续翻页直到成功取得显式空页；Bitget 必须在固定 cutoff 下取得连续两轮完整扫描集合一致和相同空终点。Bitget 没有公布历史保留期；OKX 公开说明最多约三个月，但没有给出可据此推导精确起点的日历边界。服务不宣称覆盖合约上市以来、cutoff 之后或交易所未返回的记录。

资金费率使用独立、无 API key、secret 或 password 的 CCXT 公共客户端；它不会获得交易 gateway、账户设置、持仓或订单能力。远端请求失败只更新资金费率同步状态，不推进或重试订单，也不改变对冲状态。临时网络类失败最多额外重试三次，间隔为 1、2、4 秒；响应结构、身份、分页或数据完整性错误不会用盲目立即重试掩盖。

数据与现有业务表共用 `TRADING_DATABASE_PATH` 指向的 SQLite 文件，但只写入三张独立持久表：`funding_rate_history` 保存当前版本，`funding_rate_revisions` 永久保存应用观察到的旧版本，`funding_rate_sync_state` 分别保存全范围 `coverage` 与增量 `incremental` 状态。不自动删除这些记录，也不提供费率历史查询或导出入口，因此数据库文件会持续增长，备份和容量规划必须包含这些表。运行中的同步状态可通过下述只读页面和 API 查看。

诊断时应分别查看 `coverage_status` 的 `PENDING`/`BACKFILLING`/`CAUGHT_UP`/`INCOMPLETE` 与 `incremental_status` 的 `IDLE`/`RUNNING`/`INCOMPLETE`，不能用增量成功覆盖一次全范围失败。关键 stdout 结构化事件包括 `funding_market_discovery_completed`/`funding_market_discovery_incomplete`、`funding_coverage_started`/`funding_coverage_completed`、`funding_page_committed`、`funding_incremental_completed`/`funding_incremental_blocked`、`funding_request_retry`、`funding_task_incomplete`、`funding_rate_revised` 和 `funding_sync_fatal`。事件只记录 allowlist 内的 exchange、market、generation、cutoff、游标、计数和脱敏错误上下文，不记录凭证、headers 或完整原始错误对象。

## 在线运行状态

首页点击「运行状态与资金费率同步」，或打开 `http://127.0.0.1:3000/status.html`（默认端口）。页面展示服务健康、同步器状态、两交易所最近发现结果，以及按交易所汇总的活跃/非活跃市场数量、全范围/增量状态计数。每 10 秒刷新一次，支持手动刷新；请求超过 10 秒或刷新失败会明确标记历史快照已过期。切换到后台或离开页面时暂停轮询。

| 只读入口 | 语义 |
| --- | --- |
| `GET /health/live` | `200` 表示 HTTP 进程可响应，不访问数据库或交易所 |
| `GET /health/ready` | 服务阶段为 `RUNNING` 且现有 SQLite 连接的 `SELECT 1` 成功时 `200`；否则 `503`，JSON 保留实际服务阶段和数据库检查结果 |
| `GET /api/status` | 服务健康与资金费率同步汇总快照，不含 `markets` 明细；`generatedAt` 为 UTC ISO 时间，`uptimeMs`、`intervalMs` 以毫秒为单位；读取失败返回结构化错误 |

状态响应包含 `generatedAt`、`status`、`service{phase,startedAt,uptimeMs}`、`database` 与 `funding{status,intervalMs,lastFatal,exchanges}`。每个交易所仅含 `exchangeId`、`counts{total,active,inactive,coverage,incremental}` 和 `discovery`；全范围与增量的全部状态分类始终存在，零计数也返回。

健康探针的 `503` 是健康结果，响应包含 `status`、`service`、`database`；数据库失败含脱敏 `error`。其余接口异常继续使用现有 `{requestId, error}` 格式。所有状态和健康响应均禁止缓存、保留本机 Host 边界。读取复用服务持有的数据库连接，不需要停机或打开第二个数据库连接，也不会触发同步、交易所请求或业务写入。

服务就绪不证明交易所可用或资金同步完整。资金同步 fatal 会在页面保留，后续停止事件不会抹掉故障，也不会单独使交易 HTTP 服务失去就绪。发现结果与 fatal 来自本进程内存，重启后重置；市场计数来自持久表。`BACKFILLING`/`RUNNING` 也可能是上次中断的记录，不等于当前进程正在处理该市场；`CAUGHT_UP` 只证明接口可见范围至该市场已持久化的覆盖截止时间。页面分别统计全范围与增量状态，不根据最新结算时间猜测历史覆盖完整。

`service.startedAt` 在服务成功启动前为 `null`，`uptimeMs` 为 `0`；运行时长从监听与同步启动完成后计起。正常快照不输出数据库路径配置，公开错误不返回凭证或堆栈；错误中的必要文件路径保留用于定位故障。

单市场失败原因仍保留在数据库中，不在汇总快照返回；完整请求证据在 stdout 中，可按交易所、market、generation 查找 `funding_task_incomplete`。市场发现和同步器 fatal 的完整脱敏错误链可在页面展开。操作说明见 [运行状态与资金费率同步](docs/usage/operator-guide.md#运行状态与资金费率同步)。

## stdout JSON 日志

服务把启动、HTTP、后台恢复和逐笔订单生命周期记录为一行一条的 Pino JSON，并统一写到 stdout。启动时会记录 `.env` 是否加载、服务开始监听或失败的具体安全原因；正常关闭会记录完整的停止生命周期。

每个新订单及其后续有效状态变化使用以下事件名：

- `order_planned`
- `order_submit_started`
- `order_submit_succeeded`
- `order_submit_uncertain`
- `order_rejected_before_submit`：请求发出前失败
- `order_rejected_by_exchange`：交易所明确拒单，`evidence` 含错误码和响应原文
- `order_status_changed`
- `order_terminal`

下单失败（拒单或结果不确定）的 `evidence` 还包含请求的 method、path、query、请求 body、HTTP 状态码和交易所响应，便于还原实际发出的参数；没有收到响应时会写明。请求头不记录，因为其中有 API key、签名和密码。CCXT 错误中完整的交易所 JSON 响应只遮盖已配置的真实凭证值，不按 `sign`、`token` 等关键词猜测。

交易事件只允许输出对冲任务/订单关联 ID、执行模式与状态、交易所、symbol、订单角色/类型/方向、委托量/成交量/剩余量、限价/成交均价、GTC、仓位方向、保证金模式、订单状态，以及失败码、失败检查、期望/实际值与脱敏后的错误证据。相同的轮询快照不会重复记录；`closed`、`canceled`、`rejected` 等可靠终态会额外记录 `order_terminal`。

每个完成的 HTTP 请求只记录一条 `request completed`：状态码低于 `400` 时为 `info`，且不带失败请求快照；`4xx` 为 `warn`，`5xx` 为 `error`。失败日志带 `httpError`，以及 `httpRequest` 快照（`method`、包含 query 的 `url`、`body`、`truncated`、`originalByteLength`）。Host/Origin 会在任何 body 观察或 parser 运行前检查；该边界早拒绝的 `403` 不读取或缓存攻击 payload，日志 body 为 `null`。路由解析前发现畸形 URL 时返回结构化 `400`，保留安全响应头与一条完成日志，不读取 body，日志 URL 使用 `[Unavailable]`。

全局 Fastify body 解析上限显式为 `1 MiB`，原始 body 观察另有固定 `1 MiB` 安全预算；路由显式配置更大的解析上限也不会扩大观察预算。无法安全结构化的原始正文（例如畸形 JSON）一律记录为 `[Unavailable]`，不输出原文或前缀。解析后的 body 会递归隐藏 API key、secret、password、passphrase、signature、authorization、cookie 等凭证字段，以及 credentials/auth 容器；query 中对应的字段也会在解码键名后隐藏，普通诊断字段保留。当前已配置的敏感值仍先被完整替换，再将最终 body 按 UTF-8 最多 `8192` 字节截断；`1 MiB` 是原始观察安全预算，`8192` 是最终日志输出上限。请求 headers、服务的完整 HTTP 响应 body、原始 CCXT 请求/响应对象（下单失败时按上文单独记录请求和响应正文）、完整环境变量和任意错误属性不进入日志。错误诊断通过白名单保留脱敏后的具体消息、错误码、实际可读取的远端状态与错误正文，以及 cause / AggregateError 原因链；同次失败日志还保留安全 stack。错误证据和界面消息不因显示长度截断，以上 `8192` 字节限制仅适用于请求 body 快照。凭证错误实际值仍仅为 `missing` 或 `present-but-invalid`。

HTTP 错误体统一为 `{ "requestId", "error": { "code", "phase", "subject", "expected", "actual", "message", "occurredAt" } }`。中文说明与对象、期望和实际值对应；有底层原因时，`error` 还包含可选的 `evidence`，展示脱敏后的错误链和远端失败证据。HTTP 证据不含堆栈，完整安全堆栈保留在同次失败日志中；确认失效证据在脱敏后写入 SQLite，重启后仍可查看。凭证错误只显示具体字段及 `missing` / `present-but-invalid`。完整响应示例与处理步骤见 [操作员使用说明](docs/usage/operator-guide.md#界面错误与日志)。

失败的预检请求不会向 SQLite 写入对冲任务。同步请求失败不会再额外记录 `unhandled_http_request_failure`；确认接口返回 `202` 后的后台执行不属于该 HTTP 完成日志，异步失败仍单独记录 `background_confirmation_failed`。日志是旁路行为：stdout 写入失败不会改变 SQLite 状态、触发重试或重复下单。

应用本身不创建日志文件，也不负责保留或轮转。需要持久化时，由 systemd、Docker 或其他进程管理器采集 stdout，并在外部配置访问权限、保留期和轮转策略；不要把日志文件放入仓库。

如何对照界面错误与日志做诊断，见 [操作员使用说明 · 界面错误与日志](docs/usage/operator-guide.md#界面错误与日志)。

## 执行模式与操作恢复（摘要）

界面提供三种模式：`CONTRACT_FIRST`、`SPOT_FIRST`、`CONCURRENT`。模式语义、GTC 等待、对冲状态机、重启后用对冲任务 ID 加载，以及 `HEDGE_INCOMPLETE` 人工处理步骤，见 [操作员使用说明](docs/usage/operator-guide.md)。

独立单次任务只有 `PENDING_CONFIRMATION` 可确认。首次预检与确认复检都会依次刷新两腿市场，再按账户设置、数量、两腿名义金额、两腿资金的顺序检查，首错即停。确认请求等待复检及执行认领事务提交成功后才返回 `202` 并调度后台执行。复检失败且失效事务提交成功时返回 `409`，任务进入无订单的终态 `PREFLIGHT_INVALIDATED`；修正错误后必须重新预检。`EXECUTING` / `WAITING_HEDGE` 由监控续跑，不接受再次确认。

同一页面可选择「串行循环对冲」，填写总基础币数量与每轮上限。**一次确认授权整个循环**；后台每 5 秒扫描，只在当前轮完全对账并可靠 `HEDGED` 后创建下一轮，每轮按 `min(每轮上限, 剩余量)` 重新预检和确认复检。交易所、交易对、模式以及首次确认的市场与账户约束固定；余额和价格可以变化，但仍须满足当轮检查。页面每 5 秒只读刷新，关闭页面不撤销授权，服务重启后从同一数据库继续。

循环只累计各可靠完成轮的实际基础币配平量，实际成交可能少于目标；旧版本按 USDT 预算提交的 Bitget 现货订单还可能超过目标，超额如实显示。不可交易尾差或可靠失败轮使循环 `STOPPED`，尾差不算完成。未决订单继续查原 client ID，不自动重发或生成替代轮；停止和完成的循环均不能重新激活。本期没有暂停/继续或撤单入口。保存循环 ID，异常时先加载原循环与最新子任务核对，操作步骤见 [操作员使用说明 · 串行循环对冲](docs/usage/operator-guide.md#串行循环对冲)。

循环接口为 `POST /api/hedge-loops/preflight`（创建预览，`201`）、`POST /api/hedge-loops/:id/confirm`（提交整个循环授权，`202`）及 `GET /api/hedge-loops/:id`（本地进度与最新一轮快照）。确认请求体仍须为 `{ "riskAcknowledged": true }`；`202` 只表示受理。读取不查交易所、不推进交易，原 `/api/hedges` 独立单次流程继续可用；循环子任务须由父循环授权。

## 本地 HTTP 安全边界

服务只提供明文 HTTP，并且只绑定 `127.0.0.1` 或 `::1`。请求还会校验原始 `Host`；所有 `POST` 请求都必须提供同源的回环 `Origin`，并与原始 `Host` 的主机及端口精确匹配。服务不信任 `Forwarded` 或 `X-Forwarded-*`，以降低 DNS rebinding 和代理头欺骗风险。不要用反向代理把它暴露到局域网或公网。

界面上的风险勾选只是一次本地显式确认门槛，不是身份认证、用户鉴权，也不能证明操作确实由某个人完成。任何能在本机进程权限和回环网络边界内发请求的程序，都可能调用本地 API；应同时使用操作系统账户、文件权限和本机访问控制保护服务。

## 测试边界

自动化测试使用 fake 交易所网关和临时或内存 SQLite，不读取真实凭证、不访问真实交易所、不提交真实订单，也不使用真实资金。当前验证没有声称运行过交易所 sandbox；接入真实账户前必须由操作员独立核对账户模式、权限、市场规则和风险。
